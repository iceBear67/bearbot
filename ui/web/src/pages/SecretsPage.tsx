import React, { useCallback, useEffect, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { apiRequest, formatTime } from "../api/client";
import type { VaultCredential, VaultRuntimeInfo, VaultStatus } from "../api/types";
import { useWSTopic } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";

const PRESET_PLACEMENTS: Array<{ value: string; label: string }> = [
  { value: "header:*", label: "全部请求头（header:*）" },
  { value: "authorization:basic", label: "Basic 认证（authorization:basic）" },
  { value: "query:*", label: "全部查询参数（query:*）" },
  { value: "path", label: "URL 路径（path）" },
  { value: "body", label: "请求正文（body）" },
];
const PRESET_PLACEMENT_SET = new Set(PRESET_PLACEMENTS.map((p) => p.value));

export const SecretsPage: React.FC = () => {
  const [vaultEnabled, setVaultEnabled] = useState(true);
  const [runtime, setRuntime] = useState<VaultRuntimeInfo | null>(null);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [creds, setCreds] = useState<VaultCredential[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copiedDummy, setCopiedDummy] = useState<string | null>(null);

  // Drawer for add/edit
  const [drawerMode, setDrawerMode] = useState<null | "add" | "edit">(null);
  const [formName, setFormName] = useState("");
  const [formSecret, setFormSecret] = useState("");
  const [formHosts, setFormHosts] = useState("");
  const [formPaths, setFormPaths] = useState("");
  const [formPlacements, setFormPlacements] = useState<string[]>([]);
  const [formHeaderNames, setFormHeaderNames] = useState("");
  const [formQueryNames, setFormQueryNames] = useState("");
  const [formApplyHTTP, setFormApplyHTTP] = useState(false);
  const [saving, setSaving] = useState(false);

  // Rotate / Delete / Reveal states
  const [rotateTarget, setRotateTarget] = useState<string | null>(null);
  const [rotateSecret, setRotateSecret] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; secret: string; hideAt: number } | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      const st = await apiRequest<{ enabled: boolean; runtime?: VaultRuntimeInfo; status?: VaultStatus | null }>("/vault/status");
      setVaultEnabled(st.enabled);
      setRuntime(st.runtime ?? null);
      setStatus(st.status ?? null);
      if (!st.enabled) {
        setCreds([]);
        setError(null);
        return;
      }
      const list = await apiRequest<{ credentials: VaultCredential[]; status: VaultStatus }>("/vault/credentials");
      setCreds(list.credentials ?? []);
      setStatus(list.status);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useWSTopic(
    "vault",
    useCallback(() => {
      void load();
    }, [load]),
  );

  useEffect(() => {
    if (!revealed) return;
    const t = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= revealed.hideAt) setRevealed(null);
    }, 500);
    return () => window.clearInterval(t);
  }, [revealed]);

  const openAdd = () => {
    setFormName("");
    setFormSecret("");
    setFormHosts("");
    setFormPaths("");
    setFormPlacements([]);
    setFormHeaderNames("");
    setFormQueryNames("");
    setFormApplyHTTP(false);
    setDrawerMode("add");
  };

  const openEdit = (c: VaultCredential) => {
    const raw = c.placements ?? [];
    const presets: string[] = [];
    const headerNames: string[] = [];
    const queryNames: string[] = [];
    for (const p of raw) {
      if (PRESET_PLACEMENT_SET.has(p)) {
        presets.push(p);
      } else if (p.startsWith("header:")) {
        headerNames.push(p.slice("header:".length));
      } else if (p.startsWith("query:")) {
        queryNames.push(p.slice("query:".length));
      }
    }
    setFormName(c.name);
    setFormSecret("");
    setFormHosts((c.hosts ?? []).join("\n"));
    setFormPaths((c.pathPrefixes ?? []).join("\n"));
    setFormPlacements(presets);
    setFormHeaderNames(headerNames.join("\n"));
    setFormQueryNames(queryNames.join("\n"));
    setFormApplyHTTP(c.applyToHttp);
    setDrawerMode("edit");
  };

  const parseLines = (s: string): string[] =>
    s
      .split(/[\n,]/)
      .map((x) => x.trim())
      .filter(Boolean);

  const saveDrawer = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const hosts = parseLines(formHosts);
      const pathPrefixes = parseLines(formPaths);
      const headerPlacements = parseLines(formHeaderNames).map((h) => `header:${h.toLowerCase()}`);
      const queryPlacements = parseLines(formQueryNames).map((q) => `query:${q}`);
      const placements = Array.from(new Set([...formPlacements, ...headerPlacements, ...queryPlacements]));
      if (drawerMode === "add") {
        await apiRequest("/vault/credentials", {
          method: "POST",
          body: {
            name: formName.trim(),
            secret: formSecret,
            hosts,
            pathPrefixes,
            placements,
            applyToHttp: formApplyHTTP,
          },
        });
      } else {
        await apiRequest(`/vault/credentials/${encodeURIComponent(formName)}`, {
          method: "PUT",
          body: {
            hosts,
            pathPrefixes,
            placements,
            applyToHttp: formApplyHTTP,
          },
        });
      }
      setDrawerMode(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReveal = async (name: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ name: string; secret: string }>(`/vault/credentials/${encodeURIComponent(name)}/reveal`, {
        method: "POST",
      });
      setNowMs(Date.now());
      setRevealed({ name: res.name, secret: res.secret, hideAt: Date.now() + 15_000 });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRotate = async () => {
    if (!rotateTarget) return;
    setSaving(true);
    try {
      await apiRequest(`/vault/credentials/${encodeURIComponent(rotateTarget)}/rotate`, {
        method: "POST",
        body: { secret: rotateSecret },
      });
      setRotateTarget(null);
      setRotateSecret("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setSaving(true);
    try {
      await apiRequest(`/vault/credentials/${encodeURIComponent(deleteTarget)}`, { method: "DELETE" });
      setDeleteTarget(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const filtered = creds.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return c.name.toLowerCase().includes(q) || c.dummy.toLowerCase().includes(q) || (c.hosts ?? []).some((h) => h.toLowerCase().includes(q));
  });

  if (!vaultEnabled) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900">
        <KeyRound className="mx-auto h-10 w-10 text-slate-400" />
        <h2 className="mt-3 text-base font-semibold">凭据库（Vault）未启用</h2>
        <p className="mt-1 text-xs text-slate-500">在 bearbot.toml 中配置 [vault] enabled = true 并以 root 容器模式启动后可管理透明注入凭据。</p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Status Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <StatusBadge value={runtime?.ready ? "ready" : runtime?.running ? "starting" : "stopped"} />
          <span className="font-mono">
            快照版本：v{status?.version ?? 0}（Vault 已确认 v{status?.vaultVersion ?? 0}）
          </span>
          <StatusBadge value={status?.synced ? "connected" : "draining"} label={status?.synced ? "已同步" : "待同步"} />
          {status?.lastSyncError && <span className="text-rose-600 dark:text-rose-400">{status.lastSyncError}</span>}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={load}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
          <button
            type="button"
            onClick={openAdd}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
          >
            <Plus className="h-3.5 w-3.5" /> 新增凭据
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {revealed && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/40">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
              明文凭据：{revealed.name}（{Math.max(0, Math.ceil((revealed.hideAt - nowMs) / 1000))} 秒后自动隐藏，本次查看已记入审计日志）
            </div>
            <code className="mt-1 block break-all font-mono text-xs text-slate-900 dark:text-slate-100">{revealed.secret}</code>
          </div>
          <button
            type="button"
            onClick={() => setRevealed(null)}
            className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
          >
            <EyeOff className="h-3.5 w-3.5" /> 立即隐藏
          </button>
        </div>
      )}

      {/* Search + table */}
      <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 p-3 dark:border-slate-800">
          <div className="relative max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索凭据名称、占位令牌或主机..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
            />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                <th className="px-4 py-2.5 font-medium">名称</th>
                <th className="px-4 py-2.5 font-medium">占位令牌</th>
                <th className="px-4 py-2.5 font-medium">主机限制</th>
                <th className="px-4 py-2.5 font-medium">路径 / 位置</th>
                <th className="px-4 py-2.5 font-medium">更新时间</th>
                <th className="px-4 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                    暂无凭据记录
                  </td>
                </tr>
              ) : (
                filtered.map((c) => (
                  <tr key={c.name} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono font-semibold">{c.name}</td>
                    <td className="px-4 py-3">
                      <div className="inline-flex items-center gap-1.5">
                        <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] dark:bg-slate-800">{c.dummy}</code>
                        <button
                          type="button"
                          onClick={async () => {
                            await navigator.clipboard.writeText(c.dummy);
                            setCopiedDummy(c.name);
                            window.setTimeout(() => setCopiedDummy(null), 1500);
                          }}
                          className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                          title="复制占位令牌"
                        >
                          {copiedDummy === c.name ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      {c.hosts?.length ? c.hosts.join(", ") : "所有主机"}
                    </td>
                    <td className="px-4 py-3 text-[11px] text-slate-600 dark:text-slate-400">
                      <div>路径：{c.pathPrefixes?.length ? c.pathPrefixes.join(", ") : "全部"}</div>
                      <div>
                        位置：{c.placements?.length ? c.placements.join(", ") : "全部"} · HTTP：{c.applyToHttp ? "允许" : "禁止"}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-500">{formatTime(c.updatedAt)}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleReveal(c.name)}
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-amber-600 dark:hover:bg-slate-800"
                          title="查看明文"
                        >
                          <Eye className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(c)}
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-sky-600 dark:hover:bg-slate-800"
                          title="编辑规则"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRotateTarget(c.name);
                            setRotateSecret("");
                          }}
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-violet-600 dark:hover:bg-slate-800"
                          title="轮换密钥"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(c.name)}
                          className="rounded p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                          title="删除"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add/Edit Drawer */}
      {drawerMode && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-xs">
          <form
            onSubmit={saveDrawer}
            className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">{drawerMode === "add" ? "新增凭据" : `编辑规则：${formName}`}</h3>
              <button type="button" onClick={() => setDrawerMode(null)} className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-5 flex-1 space-y-4 overflow-y-auto text-xs">
              {drawerMode === "add" && (
                <>
                  <div>
                    <label className="block font-medium">凭据名称</label>
                    <input
                      required
                      value={formName}
                      onChange={(e) => setFormName(e.target.value)}
                      placeholder="例如 openai_api_key"
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">真实密钥</label>
                    <input
                      required
                      type="password"
                      value={formSecret}
                      onChange={(e) => setFormSecret(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                </>
              )}
              <div>
                <label className="block font-medium">允许的主机后缀（每行一个，留空表示所有主机）</label>
                <textarea
                  rows={3}
                  value={formHosts}
                  onChange={(e) => setFormHosts(e.target.value)}
                  placeholder="api.openai.com"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2.5 font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block font-medium">路径前缀（每行一个，留空表示所有路径）</label>
                <textarea
                  rows={2}
                  value={formPaths}
                  onChange={(e) => setFormPaths(e.target.value)}
                  placeholder="/v1/"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2.5 font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block font-medium">允许替换的位置（全部留空表示全部位置）</label>
                <div className="mt-1.5 grid grid-cols-1 gap-1.5">
                  {PRESET_PLACEMENTS.map((p) => (
                    <label key={p.value} className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={formPlacements.includes(p.value)}
                        onChange={(e) =>
                          setFormPlacements((prev) =>
                            e.target.checked ? [...prev, p.value] : prev.filter((x) => x !== p.value),
                          )
                        }
                      />
                      <span className="font-mono">{p.label}</span>
                    </label>
                  ))}
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400">指定请求头（每行一个）</label>
                    <textarea
                      rows={2}
                      value={formHeaderNames}
                      onChange={(e) => setFormHeaderNames(e.target.value)}
                      placeholder="Authorization&#10;X-API-Key"
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2 font-mono dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400">指定查询参数（每行一个）</label>
                    <textarea
                      rows={2}
                      value={formQueryNames}
                      onChange={(e) => setFormQueryNames(e.target.value)}
                      placeholder="api_key&#10;token"
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2 font-mono dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                </div>
              </div>
              <label className="inline-flex items-center gap-2">
                <input type="checkbox" checked={formApplyHTTP} onChange={(e) => setFormApplyHTTP(e.target.checked)} />
                <span>允许在明文 HTTP 请求中替换</span>
              </label>
            </div>
            <div className="mt-4 flex justify-end gap-2 border-t border-slate-200 pt-4 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setDrawerMode(null)}
                className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium dark:border-slate-700"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {saving ? "保存中..." : "保存"}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmModal
        open={rotateTarget !== null}
        title={`轮换凭据：${rotateTarget}`}
        description="输入新的真实密钥值，保存后将立即同步至 bearbot-vault。"
        confirmLabel="确认轮换"
        busy={saving}
        onConfirm={handleRotate}
        onCancel={() => setRotateTarget(null)}
      >
        <input
          type="password"
          value={rotateSecret}
          onChange={(e) => setRotateSecret(e.target.value)}
          placeholder="输入新密钥..."
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
        />
      </ConfirmModal>

      <ConfirmModal
        open={deleteTarget !== null}
        title={`删除凭据：${deleteTarget}`}
        description="删除后该占位令牌将立即失效并从凭据库中移除。"
        confirmLabel="确认删除"
        danger
        busy={saving}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
};

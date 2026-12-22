import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, X } from "lucide-react";
import { apiRequest, formatTime } from "../api/client";
import type { VaultAuditStatus, VaultCredential, VaultHostEntry, VaultRuntimeInfo, VaultStatus } from "../api/types";
import { useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";

const PRESET_PLACEMENTS: Array<{ value: string; label: string }> = [
  { value: "header:*", label: "全部请求头（header:*）" },
  { value: "authorization:bearer", label: "Bearer 认证（authorization:bearer）" },
  { value: "authorization:basic", label: "Basic 认证（authorization:basic）" },
  { value: "query:*", label: "全部查询参数（query:*）" },
  { value: "path", label: "URL 路径（path）" },
  { value: "body", label: "请求正文（body）" },
];
const PRESET_PLACEMENT_SET = new Set(PRESET_PLACEMENTS.map((p) => p.value));

export const SecretsPage: React.FC = () => {
  const [tab, setTab] = useState<"credentials" | "audit">("credentials");
  const [vaultEnabled, setVaultEnabled] = useState(true);
  const [runtime, setRuntime] = useState<VaultRuntimeInfo | null>(null);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [creds, setCreds] = useState<VaultCredential[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copiedDummy, setCopiedDummy] = useState<string | null>(null);

  // Audit usage state
  const [auditEntries, setAuditEntries] = useState<VaultHostEntry[]>([]);
  const [auditStatus, setAuditStatus] = useState<VaultAuditStatus | null>(null);
  const [auditSearch, setAuditSearch] = useState("");
  const [auditView, setAuditView] = useState<"grouped" | "flat">("grouped");
  const [auditErr, setAuditErr] = useState<string | null>(null);
  const [clearAuditModal, setClearAuditModal] = useState(false);
  const [clearingAudit, setClearingAudit] = useState(false);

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
  const [formCleanResponse, setFormCleanResponse] = useState(false);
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

  const loadAudit = useCallback(async () => {
    try {
      const res = await apiRequest<{ hosts: VaultHostEntry[]; audit: VaultAuditStatus }>("/vault/hosts");
      setAuditEntries(res.hosts ?? []);
      setAuditStatus(res.audit);
      setAuditErr(null);
    } catch (e) {
      setAuditErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (vaultEnabled && tab === "audit") {
      void loadAudit();
    }
  }, [vaultEnabled, tab, loadAudit]);

  useWSTopic(
    "vault",
    useCallback(
      (ev: WSEvent) => {
        const payload = ev.data as { kind?: string } | null;
        if (payload?.kind === "audit_hosts") {
          if (tab === "audit") void loadAudit();
          return;
        }
        void load();
      },
      [load, loadAudit, tab],
    ),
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
    setFormCleanResponse(false);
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
    setFormCleanResponse(Boolean(c.cleanResponse));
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
            cleanResponse: formCleanResponse,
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
            cleanResponse: formCleanResponse,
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

  const handleClearAudit = async () => {
    setClearingAudit(true);
    try {
      await apiRequest("/vault/hosts/clear", { method: "POST" });
      setClearAuditModal(false);
      await loadAudit();
    } catch (e) {
      setAuditErr(e instanceof Error ? e.message : String(e));
    } finally {
      setClearingAudit(false);
    }
  };

  const filteredAudit = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    const list = q
      ? auditEntries.filter((e) => e.credential.toLowerCase().includes(q) || e.host.toLowerCase().includes(q))
      : [...auditEntries];
    list.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.credential.localeCompare(b.credential) || a.host.localeCompare(b.host));
    return list;
  }, [auditEntries, auditSearch]);

  const groupedAudit = useMemo(() => {
    const map = new Map<
      string,
      { credential: string; latestAt: number; totalCount: number; hostsMap: Map<string, { host: string; lastSeenAt: number; count: number }> }
    >();
    for (const entry of filteredAudit) {
      let group = map.get(entry.credential);
      if (!group) {
        group = { credential: entry.credential, latestAt: entry.lastSeenAt, totalCount: 0, hostsMap: new Map() };
        map.set(entry.credential, group);
      }
      group.totalCount += 1;
      if (entry.lastSeenAt > group.latestAt) group.latestAt = entry.lastSeenAt;
      const existing = group.hostsMap.get(entry.host);
      if (!existing) {
        group.hostsMap.set(entry.host, { host: entry.host, lastSeenAt: entry.lastSeenAt, count: 1 });
      } else {
        existing.count += 1;
        if (entry.lastSeenAt > existing.lastSeenAt) existing.lastSeenAt = entry.lastSeenAt;
      }
    }
    return Array.from(map.values())
      .map((g) => ({
        credential: g.credential,
        latestAt: g.latestAt,
        totalCount: g.totalCount,
        hosts: Array.from(g.hostsMap.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.host.localeCompare(b.host)),
      }))
      .sort((a, b) => b.latestAt - a.latestAt || a.credential.localeCompare(b.credential));
  }, [filteredAudit]);

  const distinctHostCount = useMemo(() => new Set(auditEntries.map((e) => e.host)).size, [auditEntries]);
  const distinctCredCount = useMemo(() => new Set(auditEntries.map((e) => e.credential)).size, [auditEntries]);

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
    <div className="space-y-4">
      <div className="flex items-center gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
        <button
          type="button"
          onClick={() => setTab("credentials")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium ${
            tab === "credentials"
              ? "bg-sky-600 text-white"
              : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          }`}
        >
          <KeyRound className="h-4 w-4" />
          凭据列表
        </button>
        <button
          type="button"
          onClick={() => setTab("audit")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium ${
            tab === "audit"
              ? "bg-sky-600 text-white"
              : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          }`}
        >
          <ShieldCheck className="h-4 w-4" />
          使用审计
        </button>
      </div>

      {tab === "audit" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <StatusBadge
                value={auditStatus?.Accepting ? "connected" : "maintenance"}
                label={auditStatus?.Accepting ? "接受上报" : "已暂停上报"}
              />
              <span>
                共 {auditEntries.length} 条日志（{distinctCredCount} 个凭据、{distinctHostCount} 个域名）
              </span>
              {auditStatus?.LastCleanupError && <span className="text-rose-500">{auditStatus.LastCleanupError}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="搜索凭据或域名..."
                  className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div className="inline-flex overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setAuditView("grouped")}
                  className={`px-2.5 py-1.5 text-xs font-medium ${
                    auditView === "grouped"
                      ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                      : "bg-white text-slate-600 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800"
                  }`}
                >
                  按凭据分组
                </button>
                <button
                  type="button"
                  onClick={() => setAuditView("flat")}
                  className={`px-2.5 py-1.5 text-xs font-medium ${
                    auditView === "flat"
                      ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                      : "bg-white text-slate-600 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800"
                  }`}
                >
                  时间明细
                </button>
              </div>
              <button
                type="button"
                onClick={loadAudit}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                title="刷新"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setClearAuditModal(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" /> 清空记录
              </button>
            </div>
          </div>

          {auditErr && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
              {auditErr}
            </div>
          )}

          {auditView === "grouped" ? (
            groupedAudit.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white px-4 py-10 text-center text-xs text-slate-400 dark:border-slate-800 dark:bg-slate-900">
                暂无凭据使用记录（仅记录实际替换了凭据的域名）
              </div>
            ) : (
              <div className="space-y-3">
                {groupedAudit.map((group) => (
                  <div
                    key={group.credential}
                    className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900/80">
                      <div className="flex items-center gap-2">
                        <KeyRound className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                        <span className="font-mono text-xs font-semibold">{group.credential}</span>
                        <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          {group.hosts.length} 个域名
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-slate-500">最近：{formatTime(group.latestAt * 1000)}</span>
                    </div>
                    <div className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {group.hosts.map((item) => (
                        <div key={`${group.credential}:${item.host}`} className="flex items-center justify-between px-4 py-2 text-xs">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-slate-800 dark:text-slate-200">{item.host}</span>
                            {item.count > 1 && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                {item.count} 次
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[11px] text-slate-500">{formatTime(item.lastSeenAt * 1000)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                    <th className="px-4 py-2.5 font-medium">凭据名称</th>
                    <th className="px-4 py-2.5 font-medium">访问域名</th>
                    <th className="px-4 py-2.5 font-medium">最近使用时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {filteredAudit.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-4 py-8 text-center text-slate-400">
                        暂无凭据使用记录（仅记录实际替换了凭据的域名）
                      </td>
                    </tr>
                  ) : (
                    filteredAudit.map((entry, idx) => (
                      <tr key={`${entry.credential}:${entry.host}:${entry.lastSeenAt}:${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-2.5 font-mono font-semibold">{entry.credential}</td>
                        <td className="px-4 py-2.5 font-mono">{entry.host}</td>
                        <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(entry.lastSeenAt * 1000)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          <ConfirmModal
            open={clearAuditModal}
            title="清空凭据使用审计记录"
            description="将清空 vault-audit.db 中的全部凭据与域名使用记录，并通知 bearbot-vault 重置上报状态。"
            confirmLabel="确认清空"
            danger
            busy={clearingAudit}
            onConfirm={handleClearAudit}
            onCancel={() => setClearAuditModal(false)}
          />
        </div>
      ) : (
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
                        位置：{c.placements?.length ? c.placements.join(", ") : "全部"} · HTTP：{c.applyToHttp ? "允许" : "禁止"} · 响应清洗：{c.cleanResponse ? "开启" : "关闭"}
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
              <div className="space-y-2.5">
                <label className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={formApplyHTTP} onChange={(e) => setFormApplyHTTP(e.target.checked)} />
                  <span>允许在明文 HTTP 请求中替换</span>
                </label>
                <label className="block">
                  <span className="inline-flex items-center gap-2">
                    <input type="checkbox" checked={formCleanResponse} onChange={(e) => setFormCleanResponse(e.target.checked)} />
                    <span>清洗 HTTP 响应中回显的真实凭据</span>
                  </span>
                  <span className="mt-0.5 block pl-6 text-[11px] text-slate-500 dark:text-slate-400">
                    开启后会对命中该凭据的响应执行解压、多编码扫描和重新编码，并收敛上游 Accept-Encoding。
                  </span>
                </label>
              </div>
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
      )}
    </div>
  );
};

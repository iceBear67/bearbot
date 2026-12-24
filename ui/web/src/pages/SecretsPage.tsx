import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import {
  Button,
  ButtonGroup,
  ButtonGroupItem,
  Checkbox,
  IconButton,
  Search,
  SideSheet,
  Switch,
  TextField,
} from "material/react";
import { apiRequest, formatTime } from "../api/client";
import type { VaultAuditStatus, VaultCredential, VaultHostEntry, VaultRuntimeInfo, VaultStatus } from "../api/types";
import { useWSTopic, type WSEvent } from "../api/ws";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { iconHtml } from "../components/iconHtml";
import { Pagination } from "../components/Pagination";
import { TonalCard } from "../components/TonalCard";
import { paginate } from "../utils/pagination";

const PRESET_PLACEMENTS: Array<{ value: string; label: string }> = [
  { value: "header:*", label: "全部请求头（header:*）" },
  { value: "authorization:bearer", label: "Bearer 认证（authorization:bearer）" },
  { value: "authorization:basic", label: "Basic 认证（authorization:basic）" },
  { value: "query:*", label: "全部查询参数（query:*）" },
  { value: "path", label: "URL 路径（path）" },
  { value: "body", label: "请求正文（body）" },
];
const PRESET_PLACEMENT_SET = new Set(PRESET_PLACEMENTS.map((p) => p.value));
const AUDIT_PAGE_SIZE = 20;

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
  const [auditPage, setAuditPage] = useState(1);
  const [auditErr, setAuditErr] = useState<string | null>(null);
  const [clearAuditModal, setClearAuditModal] = useState(false);
  const [clearingAudit, setClearingAudit] = useState(false);

  // SideSheet for add/edit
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
      const st = await apiRequest<{ enabled: boolean; runtime?: VaultRuntimeInfo; status?: VaultStatus | null }>(
        "/vault/status",
      );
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
      const res = await apiRequest<{ name: string; secret: string }>(
        `/vault/credentials/${encodeURIComponent(name)}/reveal`,
        {
          method: "POST",
        },
      );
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
      setAuditPage(1);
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
    list.sort(
      (a, b) => b.lastSeenAt - a.lastSeenAt || a.credential.localeCompare(b.credential) || a.host.localeCompare(b.host),
    );
    return list;
  }, [auditEntries, auditSearch]);

  const groupedAudit = useMemo(() => {
    const map = new Map<
      string,
      {
        credential: string;
        latestAt: number;
        totalCount: number;
        hostsMap: Map<string, { host: string; lastSeenAt: number; count: number }>;
      }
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
        hosts: Array.from(g.hostsMap.values()).sort(
          (a, b) => b.lastSeenAt - a.lastSeenAt || a.host.localeCompare(b.host),
        ),
      }))
      .sort((a, b) => b.latestAt - a.latestAt || a.credential.localeCompare(b.credential));
  }, [filteredAudit]);

  const auditPageData = useMemo(
    () => paginate(filteredAudit, auditPage, AUDIT_PAGE_SIZE),
    [filteredAudit, auditPage],
  );

  useEffect(() => {
    setAuditPage((prev) => Math.min(prev, auditPageData.totalPages));
  }, [auditPageData.totalPages]);

  const distinctHostCount = useMemo(() => new Set(auditEntries.map((e) => e.host)).size, [auditEntries]);
  const distinctCredCount = useMemo(() => new Set(auditEntries.map((e) => e.credential)).size, [auditEntries]);

  const filtered = creds.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.dummy.toLowerCase().includes(q) ||
      (c.hosts ?? []).some((h) => h.toLowerCase().includes(q))
    );
  });

  if (!vaultEnabled) {
    return (
      <TonalCard tone="low" padding="lg" className="w-full rounded-[28px]!">
        <div className="py-8 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-3xl bg-md-surface-container-high text-md-on-surface-variant">
            <KeyRound className="h-7 w-7" />
          </div>
          <h2 className="mt-4 text-base font-semibold text-md-on-surface">凭据库（Vault）未启用</h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-md-on-surface-variant">
            在 bearbot.toml 中配置 [vault] enabled = true 并以 root 容器模式启动后可管理透明注入凭据。
          </p>
        </div>
      </TonalCard>
    );
  }

  return (
    <div className="space-y-4">
      <ButtonGroup
        kind="connected"
        variant="tonal"
        selection="single"
        required
        size="s"
        ariaLabel="凭据库视图"
        value={tab}
        onChange={(e) => {
          const next = e.detail.value;
          if (next === "credentials" || next === "audit") setTab(next);
        }}
      >
        <ButtonGroupItem value="credentials" label="凭据列表" icon={iconHtml(KeyRound, 16)} />
        <ButtonGroupItem value="audit" label="使用审计" icon={iconHtml(ShieldCheck, 16)} />
      </ButtonGroup>

      {tab === "audit" ? (
        <div className="space-y-3">
          <TonalCard tone="low" className="w-full rounded-[24px]!">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-md-on-surface-variant">
                <StatusBadge
                  value={auditStatus?.Accepting ? "connected" : "maintenance"}
                  label={auditStatus?.Accepting ? "接受上报" : "已暂停上报"}
                />
                <span>
                  共 {auditEntries.length} 条日志（{distinctCredCount} 个凭据、{distinctHostCount} 个域名）
                </span>
                {auditStatus?.LastCleanupError && <span className="text-md-error">{auditStatus.LastCleanupError}</span>}
              </div>
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <div className="min-w-0 flex-1 sm:w-52 sm:flex-none">
                  <Search
                    placeholder="搜索凭据或域名..."
                    value={auditSearch}
                    className="w-full"
                    onInput={(e) => {
                      setAuditSearch((e.detail as { value?: string })?.value ?? "");
                      setAuditPage(1);
                    }}
                  />
                </div>
                <ButtonGroup
                  kind="connected"
                  variant="tonal"
                  selection="single"
                  required
                  size="xs"
                  ariaLabel="审计视图"
                  value={auditView}
                  onChange={(e) => {
                    const next = e.detail.value;
                    if (next === "grouped" || next === "flat") {
                      setAuditView(next);
                      setAuditPage(1);
                    }
                  }}
                >
                  <ButtonGroupItem value="grouped" label="按凭据分组" />
                  <ButtonGroupItem value="flat" label="时间明细" />
                </ButtonGroup>
                <IconButton
                  variant="tonal"
                  size="xs"
                  icon={iconHtml(RefreshCw, 16)}
                  ariaLabel="刷新"
                  title="刷新"
                  onClick={() => void loadAudit()}
                />
                <Button
                  variant="tonal"
                  size="xs"
                  icon={iconHtml(Trash2, 14)}
                  className="mtrl-danger-button"
                  onClick={() => setClearAuditModal(true)}
                >
                  清空记录
                </Button>
              </div>
            </div>
          </TonalCard>

          {auditErr && (
            <div className="rounded-2xl bg-md-error-container px-4 py-2.5 text-xs text-md-on-error-container">
              {auditErr}
            </div>
          )}

          {auditView === "grouped" ? (
            groupedAudit.length === 0 ? (
              <TonalCard tone="low" className="w-full rounded-[24px]!">
                <div className="py-8 text-center text-xs text-md-on-surface-variant">
                  暂无凭据使用记录（仅记录实际替换了凭据的域名）
                </div>
              </TonalCard>
            ) : (
              <div className="space-y-3">
                {groupedAudit.map((group) => (
                  <TonalCard key={group.credential} tone="low" className="w-full rounded-[24px]!">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                      <div className="flex items-center gap-2">
                        <KeyRound className="h-3.5 w-3.5 text-md-primary" />
                        <span className="font-mono text-xs font-semibold text-md-on-surface">{group.credential}</span>
                        <span className="rounded-full bg-md-surface-container-highest px-2 py-0.5 text-[11px] text-md-on-surface-variant">
                          {group.hosts.length} 个域名
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-md-on-surface-variant">
                        最近：{formatTime(group.latestAt * 1000)}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {group.hosts.map((item) => (
                        <div
                          key={`${group.credential}:${item.host}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-md-surface-container px-3.5 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2">
                            <span className="break-all font-mono text-md-on-surface">{item.host}</span>
                            {item.count > 1 && (
                              <span className="rounded-full bg-md-surface-container-high px-2 py-0.5 font-mono text-[10px] text-md-on-surface-variant">
                                {item.count} 次
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[11px] text-md-on-surface-variant">
                            {formatTime(item.lastSeenAt * 1000)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </TonalCard>
                ))}
              </div>
            )
          ) : (
            <>
              {/* Mobile flat audit cards */}
              <div className="space-y-2.5 md:hidden">
                {filteredAudit.length === 0 ? (
                  <TonalCard tone="low" className="w-full rounded-[24px]!">
                    <div className="py-6 text-center text-xs text-md-on-surface-variant">
                      暂无凭据使用记录（仅记录实际替换了凭据的域名）
                    </div>
                  </TonalCard>
                ) : (
                  auditPageData.items.map((entry, idx) => (
                    <TonalCard
                      key={`${entry.credential}:${entry.host}:${entry.lastSeenAt}:${idx}`}
                      tone="low"
                      className="w-full rounded-[24px]!"
                    >
                      <div className="space-y-1 text-xs">
                        <div className="font-mono font-semibold text-md-on-surface">{entry.credential}</div>
                        <div className="break-all font-mono text-md-on-surface-variant">{entry.host}</div>
                        <div className="font-mono text-[11px] text-md-on-surface-variant/80">
                          {formatTime(entry.lastSeenAt * 1000)}
                        </div>
                      </div>
                    </TonalCard>
                  ))
                )}
              </div>

              {/* Desktop flat audit table */}
              <TonalCard tone="low" className="hidden w-full rounded-[24px]! md:block">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-md-on-surface-variant">
                      <th className="px-3 py-2.5 font-medium">凭据名称</th>
                      <th className="px-3 py-2.5 font-medium">访问域名</th>
                      <th className="px-3 py-2.5 font-medium">最近使用时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-md-outline-variant/30">
                    {filteredAudit.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="px-3 py-8 text-center text-md-on-surface-variant">
                          暂无凭据使用记录（仅记录实际替换了凭据的域名）
                        </td>
                      </tr>
                    ) : (
                      auditPageData.items.map((entry, idx) => (
                        <tr
                          key={`${entry.credential}:${entry.host}:${entry.lastSeenAt}:${idx}`}
                          className="transition-colors hover:bg-md-surface-container/70"
                        >
                          <td className="px-3 py-3 font-mono font-semibold text-md-on-surface">{entry.credential}</td>
                          <td className="px-3 py-3 font-mono text-md-on-surface">{entry.host}</td>
                          <td className="px-3 py-3 font-mono text-md-on-surface-variant">
                            {formatTime(entry.lastSeenAt * 1000)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </TonalCard>
              <Pagination
                page={auditPageData.page}
                totalPages={auditPageData.totalPages}
                total={auditPageData.total}
                onPageChange={setAuditPage}
              />
            </>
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
        <div className="space-y-4">
          {/* Status Banner */}
          <TonalCard tone="low" className="w-full rounded-[24px]!">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-md-on-surface-variant">
                <StatusBadge value={runtime?.ready ? "ready" : runtime?.running ? "starting" : "stopped"} />
                <span className="font-mono text-md-on-surface">
                  快照版本：v{status?.version ?? 0}（Vault 已确认 v{status?.vaultVersion ?? 0}）
                </span>
                <StatusBadge
                  value={status?.synced ? "connected" : "draining"}
                  label={status?.synced ? "已同步" : "待同步"}
                />
                {status?.lastSyncError && <span className="text-md-error">{status.lastSyncError}</span>}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 15)} onClick={() => void load()}>
                  刷新
                </Button>
                <Button variant="filled" size="s" icon={iconHtml(Plus, 15)} onClick={openAdd}>
                  新增凭据
                </Button>
              </div>
            </div>
          </TonalCard>

          {error && (
            <div className="rounded-2xl bg-md-error-container px-4 py-2.5 text-xs text-md-on-error-container">
              {error}
            </div>
          )}

          {revealed && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-md-warning-container p-4 text-md-on-warning-container">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold">
                  明文凭据：{revealed.name}（{Math.max(0, Math.ceil((revealed.hideAt - nowMs) / 1000))} 秒后自动隐藏，本次查看已记入审计日志）
                </div>
                <code className="mt-1.5 block break-all rounded-xl bg-md-surface-container-lowest/80 px-3 py-2 font-mono text-xs text-md-on-surface dark:bg-md-surface-container-low">
                  {revealed.secret}
                </code>
              </div>
              <Button variant="tonal" size="xs" icon={iconHtml(EyeOff, 14)} onClick={() => setRevealed(null)}>
                立即隐藏
              </Button>
            </div>
          )}

          {/* Search + Credentials */}
          <TonalCard tone="low" className="w-full rounded-[24px]!">
            <div className="mb-3 w-full sm:max-w-sm">
              <Search
                placeholder="搜索凭据名称、占位令牌或主机..."
                value={search}
                className="w-full"
                onInput={(e) => setSearch((e.detail as { value?: string })?.value ?? "")}
              />
            </div>

            {/* Mobile credential cards */}
            <div className="space-y-3 md:hidden">
              {filtered.length === 0 ? (
                <div className="py-8 text-center text-xs text-md-on-surface-variant">暂无凭据记录</div>
              ) : (
                filtered.map((c) => (
                  <div key={c.name} className="space-y-2.5 rounded-2xl bg-md-surface-container p-3.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-sm font-semibold text-md-on-surface">{c.name}</div>
                        <div className="mt-1 flex items-center gap-1.5">
                          <code className="truncate rounded-lg bg-md-surface-container-high px-2 py-0.5 font-mono text-[11px] text-md-on-surface">
                            {c.dummy}
                          </code>
                          <IconButton
                            variant="standard"
                            size="xs"
                            icon={iconHtml(copiedDummy === c.name ? Check : Copy, 14)}
                            ariaLabel="复制占位令牌"
                            title="复制占位令牌"
                            onClick={async () => {
                              await navigator.clipboard.writeText(c.dummy);
                              setCopiedDummy(c.name);
                              window.setTimeout(() => setCopiedDummy(null), 1500);
                            }}
                          />
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-md-on-surface-variant">
                        {formatTime(c.updatedAt)}
                      </span>
                    </div>
                    <div className="space-y-1 text-[11px] text-md-on-surface-variant">
                      <div className="break-all">
                        主机：<span className="font-mono text-md-on-surface">{c.hosts?.length ? c.hosts.join(", ") : "所有主机"}</span>
                      </div>
                      <div className="break-all">路径：{c.pathPrefixes?.length ? c.pathPrefixes.join(", ") : "全部"}</div>
                      <div>
                        位置：{c.placements?.length ? c.placements.join(", ") : "全部"} · HTTP：{c.applyToHttp ? "允许" : "禁止"} · 响应清洗：{c.cleanResponse ? "开启" : "关闭"}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <Button variant="tonal" size="xs" icon={iconHtml(Eye, 14)} onClick={() => void handleReveal(c.name)}>
                        明文
                      </Button>
                      <Button variant="tonal" size="xs" icon={iconHtml(Pencil, 14)} onClick={() => openEdit(c)}>
                        编辑
                      </Button>
                      <Button
                        variant="tonal"
                        size="xs"
                        icon={iconHtml(RefreshCw, 14)}
                        onClick={() => {
                          setRotateTarget(c.name);
                          setRotateSecret("");
                        }}
                      >
                        轮换
                      </Button>
                      <Button
                        variant="tonal"
                        size="xs"
                        icon={iconHtml(Trash2, 14)}
                        className="mtrl-danger-button"
                        onClick={() => setDeleteTarget(c.name)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop credentials table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-md-on-surface-variant">
                    <th className="px-3 py-2.5 font-medium">名称</th>
                    <th className="px-3 py-2.5 font-medium">占位令牌</th>
                    <th className="px-3 py-2.5 font-medium">主机限制</th>
                    <th className="px-3 py-2.5 font-medium">路径 / 位置</th>
                    <th className="px-3 py-2.5 font-medium">更新时间</th>
                    <th className="px-3 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-md-outline-variant/30">
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-8 text-center text-md-on-surface-variant">
                        暂无凭据记录
                      </td>
                    </tr>
                  ) : (
                    filtered.map((c) => (
                      <tr key={c.name} className="transition-colors hover:bg-md-surface-container/70">
                        <td className="px-3 py-3 font-mono font-semibold text-md-on-surface">{c.name}</td>
                        <td className="px-3 py-3">
                          <div className="inline-flex items-center gap-1">
                            <code className="rounded-lg bg-md-surface-container-high px-2 py-0.5 font-mono text-[11px] text-md-on-surface">
                              {c.dummy}
                            </code>
                            <IconButton
                              variant="standard"
                              size="xs"
                              icon={iconHtml(copiedDummy === c.name ? Check : Copy, 14)}
                              ariaLabel="复制占位令牌"
                              title="复制占位令牌"
                              onClick={async () => {
                                await navigator.clipboard.writeText(c.dummy);
                                setCopiedDummy(c.name);
                                window.setTimeout(() => setCopiedDummy(null), 1500);
                              }}
                            />
                          </div>
                        </td>
                        <td className="px-3 py-3 font-mono text-[11px] text-md-on-surface-variant">
                          {c.hosts?.length ? c.hosts.join(", ") : "所有主机"}
                        </td>
                        <td className="px-3 py-3 text-[11px] text-md-on-surface-variant">
                          <div>路径：{c.pathPrefixes?.length ? c.pathPrefixes.join(", ") : "全部"}</div>
                          <div>
                            位置：{c.placements?.length ? c.placements.join(", ") : "全部"} · HTTP：{c.applyToHttp ? "允许" : "禁止"} · 响应清洗：{c.cleanResponse ? "开启" : "关闭"}
                          </div>
                        </td>
                        <td className="px-3 py-3 font-mono text-[11px] text-md-on-surface-variant">
                          {formatTime(c.updatedAt)}
                        </td>
                        <td className="px-3 py-3 text-right">
                          <div className="inline-flex items-center gap-0.5">
                            <IconButton
                              variant="standard"
                              size="xs"
                              icon={iconHtml(Eye, 15)}
                              ariaLabel="查看明文"
                              title="查看明文"
                              onClick={() => void handleReveal(c.name)}
                            />
                            <IconButton
                              variant="standard"
                              size="xs"
                              icon={iconHtml(Pencil, 15)}
                              ariaLabel="编辑规则"
                              title="编辑规则"
                              onClick={() => openEdit(c)}
                            />
                            <IconButton
                              variant="standard"
                              size="xs"
                              icon={iconHtml(RefreshCw, 15)}
                              ariaLabel="轮换密钥"
                              title="轮换密钥"
                              onClick={() => {
                                setRotateTarget(c.name);
                                setRotateSecret("");
                              }}
                            />
                            <IconButton
                              variant="standard"
                              size="xs"
                              icon={iconHtml(Trash2, 15)}
                              ariaLabel="删除"
                              title="删除"
                              className="mtrl-danger-button"
                              onClick={() => setDeleteTarget(c.name)}
                            />
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </TonalCard>

          {/* Add/Edit Material SideSheet */}
          <SideSheet
            modal
            open={drawerMode !== null}
            headline={drawerMode === "add" ? "新增凭据" : `编辑规则：${formName}`}
            width={448}
            onClose={() => setDrawerMode(null)}
          >
            <form onSubmit={saveDrawer} className="flex flex-col gap-4 pb-2 text-xs">
              {drawerMode === "add" && (
                <>
                  <TextField
                    variant="filled"
                    required
                    label="凭据名称"
                    placeholder="例如 openai_api_key"
                    value={formName}
                    className="w-full"
                    onInput={(e) => setFormName(e.detail.value)}
                  />
                  <TextField
                    variant="filled"
                    required
                    type="password"
                    label="真实密钥"
                    value={formSecret}
                    className="w-full"
                    onInput={(e) => setFormSecret(e.detail.value)}
                  />
                </>
              )}
              <TextField
                variant="filled"
                label="允许的主机后缀（每行一个，留空表示所有主机）"
                rows={3}
                placeholder="api.openai.com"
                value={formHosts}
                className="w-full"
                onInput={(e) => setFormHosts(e.detail.value)}
              />
              <TextField
                variant="filled"
                label="路径前缀（每行一个，留空表示所有路径）"
                rows={2}
                placeholder="/v1/"
                value={formPaths}
                className="w-full"
                onInput={(e) => setFormPaths(e.detail.value)}
              />

              <div className="space-y-2">
                <div className="font-medium text-md-on-surface-variant">允许替换的位置（全部留空表示全部位置）</div>
                <div className="grid grid-cols-1 gap-1.5">
                  {PRESET_PLACEMENTS.map((p) => (
                    <Checkbox
                      key={p.value}
                      checked={formPlacements.includes(p.value)}
                      onChange={(e) => {
                        const checked = e.detail.checked;
                        setFormPlacements((prev) =>
                          checked ? Array.from(new Set([...prev, p.value])) : prev.filter((x) => x !== p.value),
                        );
                      }}
                    >
                      <span className="font-mono text-xs">{p.label}</span>
                    </Checkbox>
                  ))}
                </div>
                <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <TextField
                    variant="filled"
                    label="指定请求头（每行一个）"
                    rows={2}
                    placeholder="Authorization"
                    value={formHeaderNames}
                    className="w-full"
                    onInput={(e) => setFormHeaderNames(e.detail.value)}
                  />
                  <TextField
                    variant="filled"
                    label="指定查询参数（每行一个）"
                    rows={2}
                    placeholder="api_key"
                    value={formQueryNames}
                    className="w-full"
                    onInput={(e) => setFormQueryNames(e.detail.value)}
                  />
                </div>
              </div>

              <div className="space-y-3 rounded-2xl bg-md-surface-container p-3.5">
                <Switch checked={formApplyHTTP} onChange={(e) => setFormApplyHTTP(e.detail.checked)}>
                  允许在明文 HTTP 请求中替换
                </Switch>
                <div>
                  <Switch checked={formCleanResponse} onChange={(e) => setFormCleanResponse(e.detail.checked)}>
                    清洗 HTTP 响应中回显的真实凭据
                  </Switch>
                  <p className="mt-1 text-[11px] leading-relaxed text-md-on-surface-variant">
                    开启后会对命中该凭据的响应执行解压、多编码扫描和重新编码，并收敛上游 Accept-Encoding。
                  </p>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="text" onClick={() => setDrawerMode(null)}>
                  取消
                </Button>
                <Button variant="filled" type="submit" disabled={saving} loading={saving}>
                  {saving ? "保存中..." : "保存"}
                </Button>
              </div>
            </form>
          </SideSheet>

          <ConfirmModal
            open={rotateTarget !== null}
            title={`轮换凭据：${rotateTarget}`}
            description="输入新的真实密钥值，保存后将立即同步至 bearbot-vault。"
            confirmLabel="确认轮换"
            busy={saving}
            onConfirm={handleRotate}
            onCancel={() => setRotateTarget(null)}
          >
            <TextField
              variant="filled"
              type="password"
              label="新密钥"
              placeholder="输入新密钥..."
              value={rotateSecret}
              className="w-full"
              onInput={(e) => setRotateSecret(e.detail.value)}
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

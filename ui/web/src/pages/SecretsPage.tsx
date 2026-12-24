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
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { iconHtml } from "../components/iconHtml";
import { Pagination } from "../components/Pagination";
import { ResponsiveTable } from "../components/ResponsiveTable";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { paginate } from "../utils/pagination";
import { useI18n, type MessageKey } from "../i18n";

const PRESET_PLACEMENTS: Array<{ value: string; labelKey: MessageKey }> = [
  { value: "header:*", labelKey: "secrets.placement.headerAll" },
  { value: "authorization:bearer", labelKey: "secrets.placement.bearer" },
  { value: "authorization:basic", labelKey: "secrets.placement.basic" },
  { value: "query:*", labelKey: "secrets.placement.queryAll" },
  { value: "path", labelKey: "secrets.placement.path" },
  { value: "body", labelKey: "secrets.placement.body" },
];
const PRESET_PLACEMENT_SET = new Set(PRESET_PLACEMENTS.map((p) => p.value));
const AUDIT_PAGE_SIZE = 20;

interface CredentialForm {
  name: string;
  secret: string;
  hosts: string;
  paths: string;
  placements: string[];
  headerNames: string;
  queryNames: string;
  applyHTTP: boolean;
  cleanResponse: boolean;
}

const EMPTY_FORM: CredentialForm = {
  name: "",
  secret: "",
  hosts: "",
  paths: "",
  placements: [],
  headerNames: "",
  queryNames: "",
  applyHTTP: false,
  cleanResponse: false,
};

const parseLines = (s: string): string[] =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

export const SecretsPage: React.FC = () => {
  const { t } = useI18n();
  const [tab, setTab] = useState<"credentials" | "audit">("credentials");
  const [vaultEnabled, setVaultEnabled] = useState(true);
  const [runtime, setRuntime] = useState<VaultRuntimeInfo | null>(null);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [creds, setCreds] = useState<VaultCredential[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { copiedKey: copiedDummy, copy: copyDummy } = useCopyFeedback<string>(1500);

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
  const [form, setForm] = useState<CredentialForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  // Rotate / Delete / Reveal states
  const [rotateTarget, setRotateTarget] = useState<string | null>(null);
  const [rotateSecret, setRotateSecret] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; secret: string; hideAt: number } | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const patchForm = (patch: Partial<CredentialForm>) => setForm((prev) => ({ ...prev, ...patch }));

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
      setError(errMsg(e));
    }
  }, []);

  const loadAudit = useCallback(async () => {
    try {
      const res = await apiRequest<{ hosts: VaultHostEntry[]; audit: VaultAuditStatus }>("/vault/hosts");
      setAuditEntries(res.hosts ?? []);
      setAuditStatus(res.audit);
      setAuditErr(null);
    } catch (e) {
      setAuditErr(errMsg(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (vaultEnabled && tab === "audit") void loadAudit();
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
    setForm(EMPTY_FORM);
    setDrawerMode("add");
  };

  const openEdit = (c: VaultCredential) => {
    const presets: string[] = [];
    const headerNames: string[] = [];
    const queryNames: string[] = [];
    for (const p of c.placements ?? []) {
      if (PRESET_PLACEMENT_SET.has(p)) presets.push(p);
      else if (p.startsWith("header:")) headerNames.push(p.slice("header:".length));
      else if (p.startsWith("query:")) queryNames.push(p.slice("query:".length));
    }
    setForm({
      name: c.name,
      secret: "",
      hosts: (c.hosts ?? []).join("\n"),
      paths: (c.pathPrefixes ?? []).join("\n"),
      placements: presets,
      headerNames: headerNames.join("\n"),
      queryNames: queryNames.join("\n"),
      applyHTTP: c.applyToHttp,
      cleanResponse: Boolean(c.cleanResponse),
    });
    setDrawerMode("edit");
  };

  const saveDrawer = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const ruleBody = {
        hosts: parseLines(form.hosts),
        pathPrefixes: parseLines(form.paths),
        placements: Array.from(
          new Set([
            ...form.placements,
            ...parseLines(form.headerNames).map((h) => `header:${h.toLowerCase()}`),
            ...parseLines(form.queryNames).map((q) => `query:${q}`),
          ]),
        ),
        applyToHttp: form.applyHTTP,
        cleanResponse: form.cleanResponse,
      };
      if (drawerMode === "add") {
        await apiRequest("/vault/credentials", {
          method: "POST",
          body: { name: form.name.trim(), secret: form.secret, ...ruleBody },
        });
      } else {
        await apiRequest(`/vault/credentials/${encodeURIComponent(form.name)}`, { method: "PUT", body: ruleBody });
      }
      setDrawerMode(null);
      await load();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReveal = async (name: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ name: string; secret: string }>(
        `/vault/credentials/${encodeURIComponent(name)}/reveal`,
        { method: "POST" },
      );
      setNowMs(Date.now());
      setRevealed({ name: res.name, secret: res.secret, hideAt: Date.now() + 15_000 });
    } catch (err) {
      setError(errMsg(err));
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
      setError(errMsg(err));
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
      setError(errMsg(err));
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
      setAuditErr(errMsg(e));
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
          <h2 className="mt-4 text-base font-semibold text-md-on-surface">{t("secrets.disabledTitle")}</h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-md-on-surface-variant">
            {t("secrets.disabledDesc")}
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
        ariaLabel={t("secrets.viewAria")}
        value={tab}
        onChange={(e) => {
          const next = e.detail.value;
          if (next === "credentials" || next === "audit") setTab(next);
        }}
      >
        <ButtonGroupItem value="credentials" label={t("secrets.tab.credentials")} icon={iconHtml(KeyRound, 16)} />
        <ButtonGroupItem value="audit" label={t("secrets.tab.audit")} icon={iconHtml(ShieldCheck, 16)} />
      </ButtonGroup>

      {tab === "audit" ? (
        <div className="space-y-3">
          <TonalCard tone="low" className="w-full">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-md-on-surface-variant">
                <StatusBadge
                  value={auditStatus?.Accepting ? "connected" : "maintenance"}
                  label={auditStatus?.Accepting ? t("secrets.auditAccepting") : t("secrets.auditPaused")}
                />
                <span>
                  {t("secrets.auditSummary", { entries: auditEntries.length, creds: distinctCredCount, hosts: distinctHostCount })}
                </span>
                {auditStatus?.LastCleanupError && <span className="text-md-error">{auditStatus.LastCleanupError}</span>}
              </div>
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <div className="min-w-0 flex-1 sm:w-52 sm:flex-none">
                  <Search
                    placeholder={t("secrets.searchAudit")}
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
                  ariaLabel={t("secrets.auditViewAria")}
                  value={auditView}
                  onChange={(e) => {
                    const next = e.detail.value;
                    if (next === "grouped" || next === "flat") {
                      setAuditView(next);
                      setAuditPage(1);
                    }
                  }}
                >
                  <ButtonGroupItem value="grouped" label={t("secrets.auditGrouped")} />
                  <ButtonGroupItem value="flat" label={t("secrets.auditFlat")} />
                </ButtonGroup>
                <IconButton
                  variant="tonal"
                  size="xs"
                  icon={iconHtml(RefreshCw, 16)}
                  ariaLabel={t("common.refresh")}
                  title={t("common.refresh")}
                  onClick={() => void loadAudit()}
                />
                <Button
                  variant="tonal"
                  size="xs"
                  icon={iconHtml(Trash2, 14)}
                  className="mtrl-danger-button"
                  onClick={() => setClearAuditModal(true)}
                >
                  {t("secrets.clearRecords")}
                </Button>
              </div>
            </div>
          </TonalCard>

          {auditErr && <AlertBanner>{auditErr}</AlertBanner>}

          {auditView === "grouped" ? (
            groupedAudit.length === 0 ? (
              <TonalCard tone="low" className="w-full">
                <div className="py-8 text-center text-xs text-md-on-surface-variant">
                  {t("secrets.emptyAudit")}
                </div>
              </TonalCard>
            ) : (
              <div className="space-y-3">
                {groupedAudit.map((group) => (
                  <TonalCard key={group.credential} tone="low" className="w-full">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                      <div className="flex items-center gap-2">
                        <KeyRound className="h-3.5 w-3.5 text-md-primary" />
                        <span className="font-mono text-xs font-semibold text-md-on-surface">{group.credential}</span>
                        <span className="rounded-full bg-md-surface-container-highest px-2 py-0.5 text-[11px] text-md-on-surface-variant">
                          {t("secrets.hostCount", { count: group.hosts.length })}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-md-on-surface-variant">
                        {t("secrets.latest", { time: formatTime(group.latestAt * 1000) })}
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
                                {t("secrets.times", { count: item.count })}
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
              <ResponsiveTable
                rows={filteredAudit.length === 0 ? [] : auditPageData.items}
                rowKey={(entry, idx) => `${entry.credential}:${entry.host}:${entry.lastSeenAt}:${idx}`}
                emptyText={t("secrets.emptyAudit")}
                renderCard={(entry) => (
                  <div className="space-y-1 text-xs">
                    <div className="font-mono font-semibold text-md-on-surface">{entry.credential}</div>
                    <div className="break-all font-mono text-md-on-surface-variant">{entry.host}</div>
                    <div className="font-mono text-[11px] text-md-on-surface-variant/80">
                      {formatTime(entry.lastSeenAt * 1000)}
                    </div>
                  </div>
                )}
                columns={[
                  { header: t("secrets.col.credential"), tdClassName: "font-mono font-semibold text-md-on-surface", render: (e) => e.credential },
                  { header: t("secrets.col.host"), tdClassName: "font-mono text-md-on-surface", render: (e) => e.host },
                  { header: t("secrets.col.lastSeen"), tdClassName: "font-mono text-md-on-surface-variant", render: (e) => formatTime(e.lastSeenAt * 1000) },
                ]}
              />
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
            title={t("secrets.clearTitle")}
            description={t("secrets.clearDesc")}
            confirmLabel={t("secrets.clearConfirm")}
            danger
            busy={clearingAudit}
            onConfirm={handleClearAudit}
            onCancel={() => setClearAuditModal(false)}
          />
        </div>
      ) : (
        <div className="space-y-4">
          {/* Status Banner */}
          <TonalCard tone="low" className="w-full">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-md-on-surface-variant">
                <StatusBadge value={runtime?.ready ? "ready" : runtime?.running ? "starting" : "stopped"} />
                <span className="font-mono text-md-on-surface">
                  {t("secrets.version", { version: status?.version ?? 0, vaultVersion: status?.vaultVersion ?? 0 })}
                </span>
                <StatusBadge
                  value={status?.synced ? "connected" : "draining"}
                  label={status?.synced ? t("secrets.synced") : t("secrets.pendingSync")}
                />
                {status?.lastSyncError && <span className="text-md-error">{status.lastSyncError}</span>}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="tonal" size="s" icon={iconHtml(RefreshCw, 15)} onClick={() => void load()}>
                  {t("common.refresh")}
                </Button>
                <Button variant="filled" size="s" icon={iconHtml(Plus, 15)} onClick={openAdd}>
                  {t("secrets.add")}
                </Button>
              </div>
            </div>
          </TonalCard>

          {error && <AlertBanner>{error}</AlertBanner>}

          {revealed && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-md-warning-container p-4 text-md-on-warning-container">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold">
                  {t("secrets.revealed", { name: revealed.name, sec: Math.max(0, Math.ceil((revealed.hideAt - nowMs) / 1000)) })}
                </div>
                <code className="mt-1.5 block break-all rounded-xl bg-md-surface-container-lowest/80 px-3 py-2 font-mono text-xs text-md-on-surface dark:bg-md-surface-container-low">
                  {revealed.secret}
                </code>
              </div>
              <Button variant="tonal" size="xs" icon={iconHtml(EyeOff, 14)} onClick={() => setRevealed(null)}>
                {t("secrets.hideNow")}
              </Button>
            </div>
          )}

          {/* Search + Credentials */}
          <TonalCard tone="low" className="w-full">
            <div className="mb-3 w-full sm:max-w-sm">
              <Search
                placeholder={t("secrets.searchCreds")}
                value={search}
                className="w-full"
                onInput={(e) => setSearch((e.detail as { value?: string })?.value ?? "")}
              />
            </div>

            <ResponsiveTable
              rows={filtered}
              rowKey={(c) => c.name}
              layout="embedded"
              mobileListClassName="space-y-3 md:hidden"
              emptyText={t("secrets.emptyCreds")}
              renderCard={(c) => (
                <div className="space-y-2.5 rounded-2xl bg-md-surface-container p-3.5 text-xs">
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
                          ariaLabel={t("secrets.copyDummy")}
                          title={t("secrets.copyDummy")}
                          onClick={() => void copyDummy(c.dummy, c.name)}
                        />
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-md-on-surface-variant">
                      {formatTime(c.updatedAt)}
                    </span>
                  </div>
                  <div className="space-y-1 text-[11px] text-md-on-surface-variant">
                    <div className="break-all">
                      {t("secrets.hostsLabel")}<span className="font-mono text-md-on-surface">{c.hosts?.length ? c.hosts.join(", ") : t("secrets.allHosts")}</span>
                    </div>
                    <div className="break-all">{t("secrets.pathsLabel")}{c.pathPrefixes?.length ? c.pathPrefixes.join(", ") : t("secrets.all")}</div>
                    <div>
                      {t("secrets.placementsLabel")}{c.placements?.length ? c.placements.join(", ") : t("secrets.all")} · {t("secrets.httpLabel")}{c.applyToHttp ? t("secrets.allowed") : t("secrets.forbidden")} · {t("secrets.cleanLabel")}{c.cleanResponse ? t("secrets.on") : t("secrets.off")}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <Button variant="tonal" size="xs" icon={iconHtml(Eye, 14)} onClick={() => void handleReveal(c.name)}>
                      {t("secrets.reveal")}
                    </Button>
                    <Button variant="tonal" size="xs" icon={iconHtml(Pencil, 14)} onClick={() => openEdit(c)}>
                      {t("secrets.edit")}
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
                      {t("secrets.rotate")}
                    </Button>
                    <Button
                      variant="tonal"
                      size="xs"
                      icon={iconHtml(Trash2, 14)}
                      className="mtrl-danger-button"
                      onClick={() => setDeleteTarget(c.name)}
                    >
                      {t("secrets.delete")}
                    </Button>
                  </div>
                </div>
              )}
              columns={[
                { header: t("secrets.col.name"), tdClassName: "font-mono font-semibold text-md-on-surface", render: (c) => c.name },
                {
                  header: t("secrets.col.dummy"),
                  render: (c) => (
                    <div className="inline-flex items-center gap-1">
                      <code className="rounded-lg bg-md-surface-container-high px-2 py-0.5 font-mono text-[11px] text-md-on-surface">
                        {c.dummy}
                      </code>
                      <IconButton
                        variant="standard"
                        size="xs"
                        icon={iconHtml(copiedDummy === c.name ? Check : Copy, 14)}
                        ariaLabel={t("secrets.copyDummy")}
                        title={t("secrets.copyDummy")}
                        onClick={() => void copyDummy(c.dummy, c.name)}
                      />
                    </div>
                  ),
                },
                {
                  header: t("secrets.col.hosts"),
                  tdClassName: "font-mono text-[11px] text-md-on-surface-variant",
                  render: (c) => (c.hosts?.length ? c.hosts.join(", ") : t("secrets.allHosts")),
                },
                {
                  header: t("secrets.col.pathPlacements"),
                  tdClassName: "text-[11px] text-md-on-surface-variant",
                  render: (c) => (
                    <>
                      <div>{t("secrets.pathsLabel")}{c.pathPrefixes?.length ? c.pathPrefixes.join(", ") : t("secrets.all")}</div>
                      <div>
                        {t("secrets.placementsLabel")}{c.placements?.length ? c.placements.join(", ") : t("secrets.all")} · {t("secrets.httpLabel")}{c.applyToHttp ? t("secrets.allowed") : t("secrets.forbidden")} · {t("secrets.cleanLabel")}{c.cleanResponse ? t("secrets.on") : t("secrets.off")}
                      </div>
                    </>
                  ),
                },
                {
                  header: t("secrets.col.updatedAt"),
                  tdClassName: "font-mono text-[11px] text-md-on-surface-variant",
                  render: (c) => formatTime(c.updatedAt),
                },
                {
                  header: t("diag.col.actions"),
                  thClassName: "text-right",
                  tdClassName: "text-right",
                  render: (c) => (
                    <div className="inline-flex items-center gap-0.5">
                      <IconButton variant="standard" size="xs" icon={iconHtml(Eye, 15)} ariaLabel={t("secrets.viewPlain")} title={t("secrets.viewPlain")} onClick={() => void handleReveal(c.name)} />
                      <IconButton variant="standard" size="xs" icon={iconHtml(Pencil, 15)} ariaLabel={t("secrets.editRule")} title={t("secrets.editRule")} onClick={() => openEdit(c)} />
                      <IconButton
                        variant="standard"
                        size="xs"
                        icon={iconHtml(RefreshCw, 15)}
                        ariaLabel={t("secrets.rotateSecret")}
                        title={t("secrets.rotateSecret")}
                        onClick={() => {
                          setRotateTarget(c.name);
                          setRotateSecret("");
                        }}
                      />
                      <IconButton
                        variant="standard"
                        size="xs"
                        icon={iconHtml(Trash2, 15)}
                        ariaLabel={t("secrets.delete")}
                        title={t("secrets.delete")}
                        className="mtrl-danger-button"
                        onClick={() => setDeleteTarget(c.name)}
                      />
                    </div>
                  ),
                },
              ]}
            />
          </TonalCard>

          {/* Add/Edit Material SideSheet */}
          <SideSheet
            modal
            open={drawerMode !== null}
            headline={drawerMode === "add" ? t("secrets.add") : t("secrets.editTitle", { name: form.name })}
            width={448}
            onClose={() => setDrawerMode(null)}
          >
            <form onSubmit={saveDrawer} className="flex flex-col gap-4 pb-2 text-xs">
              {drawerMode === "add" && (
                <>
                  <TextField
                    variant="filled"
                    required
                    label={t("secrets.field.name")}
                    placeholder={t("secrets.field.namePlaceholder")}
                    value={form.name}
                    className="w-full"
                    onInput={(e) => patchForm({ name: e.detail.value })}
                  />
                  <TextField
                    variant="filled"
                    required
                    type="password"
                    label={t("secrets.field.secret")}
                    value={form.secret}
                    className="w-full"
                    onInput={(e) => patchForm({ secret: e.detail.value })}
                  />
                </>
              )}
              <TextField
                variant="filled"
                label={t("secrets.field.hosts")}
                rows={3}
                placeholder="api.openai.com"
                value={form.hosts}
                className="w-full"
                onInput={(e) => patchForm({ hosts: e.detail.value })}
              />
              <TextField
                variant="filled"
                label={t("secrets.field.paths")}
                rows={2}
                placeholder="/v1/"
                value={form.paths}
                className="w-full"
                onInput={(e) => patchForm({ paths: e.detail.value })}
              />

              <div className="space-y-2">
                <div className="font-medium text-md-on-surface-variant">{t("secrets.field.placements")}</div>
                <div className="grid grid-cols-1 gap-1.5">
                  {PRESET_PLACEMENTS.map((p) => (
                    <Checkbox
                      key={p.value}
                      checked={form.placements.includes(p.value)}
                      onChange={(e) => {
                        const checked = e.detail.checked;
                        setForm((prev) => ({
                          ...prev,
                          placements: checked
                            ? Array.from(new Set([...prev.placements, p.value]))
                            : prev.placements.filter((x) => x !== p.value),
                        }));
                      }}
                    >
                      <span className="font-mono text-xs">{t(p.labelKey)}</span>
                    </Checkbox>
                  ))}
                </div>
                <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <TextField
                    variant="filled"
                    label={t("secrets.field.headers")}
                    rows={2}
                    placeholder="Authorization"
                    value={form.headerNames}
                    className="w-full"
                    onInput={(e) => patchForm({ headerNames: e.detail.value })}
                  />
                  <TextField
                    variant="filled"
                    label={t("secrets.field.queries")}
                    rows={2}
                    placeholder="api_key"
                    value={form.queryNames}
                    className="w-full"
                    onInput={(e) => patchForm({ queryNames: e.detail.value })}
                  />
                </div>
              </div>

              <div className="space-y-3 rounded-2xl bg-md-surface-container p-3.5">
                <Switch checked={form.applyHTTP} onChange={(e) => patchForm({ applyHTTP: e.detail.checked })}>
                  {t("secrets.toggleHttp")}
                </Switch>
                <div>
                  <Switch checked={form.cleanResponse} onChange={(e) => patchForm({ cleanResponse: e.detail.checked })}>
                    {t("secrets.toggleClean")}
                  </Switch>
                  <p className="mt-1 text-[11px] leading-relaxed text-md-on-surface-variant">
                    {t("secrets.toggleCleanDesc")}
                  </p>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="text" onClick={() => setDrawerMode(null)}>
                  {t("common.cancel")}
                </Button>
                <Button variant="filled" type="submit" disabled={saving} loading={saving}>
                  {saving ? t("common.saving") : t("common.save")}
                </Button>
              </div>
            </form>
          </SideSheet>

          <ConfirmModal
            open={rotateTarget !== null}
            title={t("secrets.rotateTitle", { name: rotateTarget ?? "" })}
            description={t("secrets.rotateDesc")}
            confirmLabel={t("secrets.rotateConfirm")}
            busy={saving}
            onConfirm={handleRotate}
            onCancel={() => setRotateTarget(null)}
          >
            <TextField
              variant="filled"
              type="password"
              label={t("secrets.newSecret")}
              placeholder={t("secrets.newSecretPlaceholder")}
              value={rotateSecret}
              className="w-full"
              onInput={(e) => setRotateSecret(e.detail.value)}
            />
          </ConfirmModal>

          <ConfirmModal
            open={deleteTarget !== null}
            title={t("secrets.deleteTitle", { name: deleteTarget ?? "" })}
            description={t("secrets.deleteDesc")}
            confirmLabel={t("secrets.deleteConfirm")}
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

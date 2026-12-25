import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Fingerprint,
  GitCompare,
  KeyRound,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
} from "lucide-react";
import {
  Button,
  ButtonGroup,
  ButtonGroupItem,
  Dialog,
  LoadingIndicator,
  Search,
  Tab,
  Tabs,
  TextField,
} from "material/react";
import { apiRequest, formatTime } from "../api/client";
import type { AdminInfo, CheckReport, PasskeyRecord, SnapshotListing } from "../api/types";
import { AlertBanner } from "../components/AlertBanner";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { DiffViewer } from "../components/DiffViewer";
import { iconHtml } from "../components/iconHtml";
import { Pagination } from "../components/Pagination";
import { ResponsiveTable } from "../components/ResponsiveTable";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { paginate } from "../utils/pagination";
import { useI18n, type MessageKey } from "../i18n";

type SubTab = "snapshots" | "classifier" | "checks" | "admins" | "passkeys";
type ConfirmAction =
  | { kind: "rollback"; ref: string }
  | { kind: "revokeAdmin"; id: string }
  | { kind: "revokePasskey"; id: string };

const CHECKS_PAGE_SIZE = 10;
const TABS: Array<[SubTab, MessageKey]> = [
  ["snapshots", "diag.tab.snapshots"],
  ["classifier", "diag.tab.classifier"],
  ["checks", "diag.tab.checks"],
  ["admins", "diag.tab.admins"],
  ["passkeys", "diag.tab.passkeys"],
];

const CheckSection: React.FC<{ title: string; badge: React.ReactNode; children?: React.ReactNode }> = ({
  title,
  badge,
  children,
}) => (
  <div className="rounded-2xl bg-md-surface-container p-3.5">
    <div className="flex items-center justify-between gap-2">
      <span className="font-semibold text-md-on-surface">{title}</span>
      {badge}
    </div>
    {children}
  </div>
);

export const DiagnosticsPage: React.FC = () => {
  const { t } = useI18n();
  const isSm = useMediaQuery("(min-width: 640px)", true);
  const [subTab, setSubTab] = useState<SubTab>("snapshots");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Snapshots
  const [snapshots, setSnapshots] = useState<SnapshotListing | null>(null);
  const [diffRef, setDiffRef] = useState("");
  const [diffRef2, setDiffRef2] = useState("");
  const [diffData, setDiffData] = useState<{ stat: string; unified: string } | null>(null);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Classifier
  const [decisions, setDecisions] = useState<Array<Record<string, unknown>>>([]);
  const [decisionFilter, setDecisionFilter] = useState<"all" | "allow" | "deny">("all");
  const [decisionSearch, setDecisionSearch] = useState("");

  // Checks
  const [checks, setChecks] = useState<CheckReport[] | null>(null);
  const [selectedCheck, setSelectedCheck] = useState<CheckReport | null>(null);
  const [runningCheck, setRunningCheck] = useState(false);
  const [checksPage, setChecksPage] = useState(1);

  // Admins & Passkeys
  const [admins, setAdmins] = useState<AdminInfo[]>([]);
  const [newAdminToken, setNewAdminToken] = useState<{ token: string; expiresAt: string } | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>([]);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [busy, setBusy] = useState(false);

  const loadCurrent = useCallback(async () => {
    setError(null);
    try {
      if (subTab === "snapshots") {
        const res = await apiRequest<SnapshotListing>("/snapshots");
        setSnapshots(res);
        if (!diffRef && res.Entries?.length) setDiffRef(res.Entries[0].Ref);
      } else if (subTab === "classifier") {
        const res = await apiRequest<{ decisions: Array<Record<string, unknown>> }>("/diagnostics/classifier?n=30");
        setDecisions(res.decisions ?? []);
      } else if (subTab === "checks") {
        const res = await apiRequest<{ checks: CheckReport[] }>("/diagnostics/checks");
        setChecks(res.checks ?? []);
        setSelectedCheck((prev) => prev ?? res.checks?.[0] ?? null);
      } else if (subTab === "admins") {
        const res = await apiRequest<{ admins: AdminInfo[] }>("/admins");
        setAdmins(res.admins ?? []);
      } else if (subTab === "passkeys") {
        const res = await apiRequest<{ passkeys: PasskeyRecord[] }>("/auth/passkeys");
        setPasskeys(res.passkeys ?? []);
      }
    } catch (e) {
      if (subTab === "checks") {
        setChecks(null);
        setSelectedCheck(null);
      }
      setError(errMsg(e));
    }
  }, [subTab, diffRef]);

  useEffect(() => {
    void loadCurrent();
  }, [loadCurrent]);

  const loadDiff = async (r1: string, r2: string) => {
    if (!r1) return;
    setDiffModalOpen(true);
    setDiffLoading(true);
    setDiffError(null);
    setDiffData(null);
    try {
      const q = new URLSearchParams({ ref: r1 });
      if (r2) q.set("ref2", r2);
      setDiffData(await apiRequest<{ stat: string; unified: string }>(`/snapshots/diff?${q.toString()}`));
    } catch (e) {
      setDiffError(errMsg(e));
    } finally {
      setDiffLoading(false);
    }
  };

  const handleRunCheck = async () => {
    setRunningCheck(true);
    setError(null);
    try {
      const rep = await apiRequest<CheckReport>("/diagnostics/check", { method: "POST" });
      setChecksPage(1);
      await loadCurrent();
      setSelectedCheck(rep);
    } catch (e) {
      setChecks(null);
      setSelectedCheck(null);
      setError(errMsg(e));
    } finally {
      setRunningCheck(false);
    }
  };

  const handleCreateAdminToken = async () => {
    setError(null);
    try {
      setNewAdminToken(await apiRequest<{ token: string; expiresAt: string }>("/admins/token", { method: "POST", body: {} }));
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const runConfirm = async () => {
    if (!confirmAction) return;
    setBusy(true);
    try {
      if (confirmAction.kind === "rollback") {
        const res = await apiRequest<{ text: string }>("/rollback", { method: "POST", body: { snapshot: confirmAction.ref } });
        setNotice(res.text);
      } else if (confirmAction.kind === "revokeAdmin") {
        await apiRequest(`/admins/${encodeURIComponent(confirmAction.id)}`, { method: "DELETE" });
      } else {
        await apiRequest(`/auth/passkeys/${encodeURIComponent(confirmAction.id)}`, { method: "DELETE" });
      }
      setConfirmAction(null);
      await loadCurrent();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const checksPageData = useMemo(() => paginate(checks ?? [], checksPage, CHECKS_PAGE_SIZE), [checks, checksPage]);

  useEffect(() => {
    setChecksPage((prev) => Math.min(prev, checksPageData.totalPages));
  }, [checksPageData.totalPages]);

  const filteredDecisions = [...decisions]
    .reverse()
    .slice(0, 30)
    .filter((d) => decisionFilter === "all" || d.decision === decisionFilter)
    .filter(
      (d) =>
        !decisionSearch.trim() ||
        JSON.stringify(d).toLowerCase().includes(decisionSearch.trim().toLowerCase()),
    );

  const openSnapshotDiff = (ref: string) => {
    setDiffRef(ref);
    setDiffRef2("");
    void loadDiff(ref, "");
  };

  const confirmModalCopy = confirmAction
    ? confirmAction.kind === "rollback"
      ? { title: t("diag.rollbackTitle", { ref: confirmAction.ref }), description: t("diag.rollbackDesc"), confirmLabel: t("diag.rollbackConfirm") }
      : confirmAction.kind === "revokeAdmin"
        ? { title: t("diag.revokeAdminTitle", { id: confirmAction.id }), description: t("diag.revokeAdminDesc"), confirmLabel: t("diag.revokeConfirm") }
        : { title: t("diag.revokePasskeyTitle", { id: confirmAction.id }), description: t("diag.revokePasskeyDesc"), confirmLabel: t("diag.revokeConfirm") }
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <Tabs
            variant="secondary"
            scrollable={!isSm}
            ariaLabel={t("diag.modulesAria")}
            value={subTab}
            onChange={(e) => {
              const next = e.detail.value as SubTab | null;
              if (next && TABS.some(([id]) => id === next)) setSubTab(next);
            }}
          >
            {TABS.map(([id, labelKey]) => (
              <Tab key={id} value={id} label={t(labelKey)} />
            ))}
          </Tabs>
        </div>
        <Button variant="tonal" size="xs" icon={iconHtml(RefreshCw, 14)} onClick={() => void loadCurrent()}>
          {t("common.refresh")}
        </Button>
      </div>

      {notice && <AlertBanner tone="success">{notice}</AlertBanner>}
      {error && <AlertBanner>{error}</AlertBanner>}

      {subTab === "snapshots" && (
        <div className="space-y-4">
          <TonalCard tone="container" className="w-full">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-md-on-surface-variant">
              <span>
                {t("diag.currentRunning")}<strong className="font-mono text-md-on-surface">{snapshots?.Running || "—"}</strong>
              </span>
              <span>
                {t("diag.lastGood")}<strong className="font-mono text-md-on-surface">{snapshots?.LastGood || "—"}</strong>
              </span>
              <span>
                {t("diag.defaultTarget")}<strong className="font-mono text-md-on-surface">{snapshots?.DefaultTarget || "—"}</strong>
              </span>
            </div>
          </TonalCard>

          <ResponsiveTable
            rows={snapshots?.Entries ?? []}
            rowKey={(e) => e.Ref}
            emptyText={t("diag.emptySnapshots")}
            renderCard={(e) => (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{e.Ref}</span>
                  <span className="font-mono text-[11px] text-md-on-surface-variant">{formatTime(e.Time)}</span>
                </div>
                <div className="text-md-on-surface">{e.Summary}</div>
                <div className="font-mono text-[11px] text-md-on-surface-variant">{t("diag.requester")}{e.Requester || "—"}</div>
                <div className="flex items-center gap-2 pt-1">
                  <Button variant="tonal" size="xs" icon={iconHtml(GitCompare, 14)} onClick={() => openSnapshotDiff(e.Ref)}>
                    {t("diag.diff")}
                  </Button>
                  <Button
                    variant="tonal"
                    size="xs"
                    icon={iconHtml(RotateCcw, 14)}
                    className="mtrl-danger-button"
                    onClick={() => setConfirmAction({ kind: "rollback", ref: e.Ref })}
                  >
                    {t("diag.rollback")}
                  </Button>
                </div>
              </div>
            )}
            columns={[
              { header: t("diag.col.ref"), tdClassName: "whitespace-nowrap font-mono font-semibold text-md-on-surface", render: (e) => e.Ref },
              { header: t("diag.col.time"), tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (e) => formatTime(e.Time) },
              { header: t("diag.col.summary"), tdClassName: "text-md-on-surface", render: (e) => e.Summary },
              { header: t("diag.col.requester"), tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (e) => e.Requester || "—" },
              {
                header: t("diag.col.actions"),
                thClassName: "whitespace-nowrap text-right",
                tdClassName: "whitespace-nowrap text-right",
                render: (e) => (
                  <div className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <Button variant="tonal" size="xs" icon={iconHtml(GitCompare, 13)} onClick={() => openSnapshotDiff(e.Ref)}>
                      {t("diag.diff")}
                    </Button>
                    <Button
                      variant="tonal"
                      size="xs"
                      icon={iconHtml(RotateCcw, 13)}
                      className="mtrl-danger-button"
                      onClick={() => setConfirmAction({ kind: "rollback", ref: e.Ref })}
                    >
                      {t("diag.rollback")}
                    </Button>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {subTab === "classifier" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <ButtonGroup
              kind="connected"
              variant="tonal"
              selection="single"
              required
              size="xs"
              ariaLabel={t("diag.decisionFilter")}
              value={decisionFilter}
              onChange={(e) => {
                const next = e.detail.value;
                if (next === "all" || next === "allow" || next === "deny") setDecisionFilter(next);
              }}
            >
              <ButtonGroupItem value="all" label={t("diag.all")} />
              <ButtonGroupItem value="allow" label={t("diag.allowOnly")} />
              <ButtonGroupItem value="deny" label={t("diag.denyOnly")} />
            </ButtonGroup>
            <div className="w-full sm:w-64">
              <Search
                placeholder={t("diag.searchDecisions")}
                value={decisionSearch}
                className="w-full"
                onInput={(e) => setDecisionSearch((e.detail as { value?: string })?.value ?? "")}
              />
            </div>
          </div>

          <ResponsiveTable
            rows={filteredDecisions}
            rowKey={(_, i) => i}
            emptyText={t("diag.emptyDecisions")}
            renderCard={(d) => (
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{String(d.tool ?? "—")}</span>
                  <StatusBadge value={String(d.decision ?? "")} />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-md-on-surface-variant">
                  <span>{t("diag.basis")}{String(d.basis ?? "—")}</span>
                  <span>{formatTime(String(d.time ?? ""))}</span>
                </div>
                {Boolean(d.reason) && (
                  <div className="leading-relaxed text-md-on-surface-variant">{String(d.reason)}</div>
                )}
              </div>
            )}
            columns={[
              { header: t("diag.col.time"), thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (d) => formatTime(String(d.time ?? "")) },
              { header: t("diag.col.tool"), thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono font-semibold text-md-on-surface", render: (d) => String(d.tool ?? "—") },
              { header: t("diag.col.decision"), thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap", render: (d) => <StatusBadge value={String(d.decision ?? "")} /> },
              { header: t("diag.col.basis"), thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (d) => String(d.basis ?? "—") },
              { header: t("diag.col.reason"), tdClassName: "text-md-on-surface", render: (d) => String(d.reason ?? "") },
            ]}
          />
          <div className="text-right text-[11px] text-md-on-surface-variant">{t("diag.recentDecisions")}</div>
        </div>
      )}

      {subTab === "checks" && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <Button
              variant="filled"
              size="s"
              disabled={runningCheck}
              loading={runningCheck}
              icon={iconHtml(Play, 15)}
              onClick={() => void handleRunCheck()}
            >
              {runningCheck ? t("diag.runningCheck") : t("diag.runCheck")}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {checks && <TonalCard tone="low" className="w-full">
              <div className="space-y-1">
                {checks.length === 0 ? (
                  <div className="p-6 text-center text-xs text-md-on-surface-variant">{t("diag.emptyChecks")}</div>
                ) : (
                  checksPageData.items.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedCheck(c)}
                      className={`flex w-full items-center justify-between gap-2 rounded-2xl px-3.5 py-3 text-left text-xs transition-colors ${
                        selectedCheck?.id === c.id
                          ? "bg-md-secondary-container text-md-on-secondary-container"
                          : "text-md-on-surface hover:bg-md-surface-container"
                      }`}
                    >
                      <span className="truncate font-mono font-medium">{c.id}</span>
                      <StatusBadge value={c.passed ? "completed" : "error"} label={c.passed ? t("common.pass") : t("common.fail")} />
                    </button>
                  ))
                )}
              </div>
              <Pagination
                className="mt-3"
                page={checksPageData.page}
                totalPages={checksPageData.totalPages}
                total={checksPageData.total}
                onPageChange={setChecksPage}
              />
            </TonalCard>}
            {(checks || selectedCheck) && <TonalCard tone="low" className={checks ? "w-full lg:col-span-2" : "w-full lg:col-span-3"}>
              {selectedCheck ? (
                <div className="space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-sm font-bold text-md-on-surface">{selectedCheck.id}</div>
                      {selectedCheck.reportPath && (
                        <div className="mt-0.5 break-all font-mono text-[11px] text-md-on-surface-variant">
                          {selectedCheck.reportPath}
                        </div>
                      )}
                    </div>
                    <StatusBadge
                      value={selectedCheck.passed ? "completed" : "error"}
                      label={selectedCheck.passed ? t("common.pass") : t("common.fail")}
                    />
                  </div>

                  <CheckSection
                    title={t("diag.checkLocation")}
                    badge={
                      <StatusBadge
                        value={selectedCheck.location.passed ? "completed" : "error"}
                        label={selectedCheck.location.passed ? t("common.pass") : t("common.failed")}
                      />
                    }
                  >
                    {selectedCheck.location.message && (
                      <p className="mt-2 text-md-on-surface-variant">{selectedCheck.location.message}</p>
                    )}
                    {(selectedCheck.location.violations?.length ?? 0) > 0 && (
                      <ul className="mt-2 space-y-1 rounded-xl bg-md-error-container p-2.5 font-mono text-[11px] text-md-on-error-container">
                        {selectedCheck.location.violations.map((v, i) => (
                          <li key={i} className="break-words">{v}</li>
                        ))}
                      </ul>
                    )}
                  </CheckSection>

                  <CheckSection
                    title={t("diag.checkTypecheck")}
                    badge={
                      <StatusBadge
                        value={!selectedCheck.typecheck.ran ? "idle" : selectedCheck.typecheck.passed ? "completed" : "error"}
                        label={!selectedCheck.typecheck.ran ? t("common.notRun") : selectedCheck.typecheck.passed ? t("common.pass") : t("common.failed")}
                      />
                    }
                  >
                    {selectedCheck.typecheck.ran &&
                      (selectedCheck.typecheck.errors?.length ?? 0) === 0 &&
                      selectedCheck.typecheck.passed && (
                        <p className="mt-2 text-md-on-surface-variant">{t("diag.typecheckClean")}</p>
                      )}
                    {(selectedCheck.typecheck.errors?.length ?? 0) > 0 && (
                      <div className="mt-2 space-y-2">
                        {selectedCheck.typecheck.errors.map((err, i) => (
                          <div key={i} className="rounded-xl bg-md-error-container/70 p-2.5 text-md-on-error-container">
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                              {err.file && (
                                <span className="font-semibold">
                                  {err.file}
                                  {err.line !== undefined ? `:${err.line}` : ""}
                                  {err.column !== undefined ? `:${err.column}` : ""}
                                </span>
                              )}
                              {err.code && (
                                <span className="rounded-md bg-md-on-error-container/10 px-1.5 py-0.5">{err.code}</span>
                              )}
                            </div>
                            <p className="mt-1 break-words">{err.message}</p>
                          </div>
                        ))}
                      </div>
                    )}
                    {selectedCheck.typecheck.output && (
                      <pre className="mt-2 max-h-56 overflow-auto rounded-xl bg-md-surface-container-lowest p-2.5 font-mono text-[11px] text-md-on-surface dark:bg-md-surface-container-low">
                        {selectedCheck.typecheck.output}
                      </pre>
                    )}
                  </CheckSection>

                  <CheckSection
                    title={t("diag.checkTrial")}
                    badge={
                      <div className="flex items-center gap-1.5">
                        {selectedCheck.trial.timedOut && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2.5 py-0.5 text-[11px] font-medium text-md-on-warning-container">
                            <AlertTriangle className="h-3 w-3" /> {t("diag.timeout")}
                          </span>
                        )}
                        <StatusBadge
                          value={!selectedCheck.trial.ran ? "idle" : selectedCheck.trial.passed ? "completed" : "error"}
                          label={!selectedCheck.trial.ran ? t("common.notRun") : selectedCheck.trial.passed ? t("common.pass") : t("common.failed")}
                        />
                      </div>
                    }
                  >
                    {selectedCheck.trial.ran &&
                      selectedCheck.trial.passed &&
                      (selectedCheck.trial.extensionErrors?.length ?? 0) === 0 &&
                      (selectedCheck.trial.warnings?.length ?? 0) === 0 &&
                      !selectedCheck.trial.stderr && (
                        <p className="mt-2 text-md-on-surface-variant">{t("diag.trialClean")}</p>
                      )}
                    {(selectedCheck.trial.extensionErrors?.length ?? 0) > 0 && (
                      <div className="mt-2 space-y-2">
                        <div className="text-[11px] font-medium text-md-error">{t("diag.extErrors")}</div>
                        {selectedCheck.trial.extensionErrors.map((err, i) => (
                          <div key={i} className="rounded-xl bg-md-error-container/70 p-2.5 text-md-on-error-container">
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                              <span className="break-all font-semibold">{err.extensionPath}</span>
                              {err.event && (
                                <span className="rounded-md bg-md-on-error-container/10 px-1.5 py-0.5">{err.event}</span>
                              )}
                            </div>
                            <p className="mt-1 break-words">{err.error}</p>
                          </div>
                        ))}
                      </div>
                    )}
                    {(selectedCheck.trial.warnings?.length ?? 0) > 0 && (
                      <div className="mt-2 space-y-1">
                        <div className="text-[11px] font-medium text-md-warning">{t("diag.warnings")}</div>
                        <ul className="space-y-1 rounded-xl bg-md-warning-container/70 p-2.5 font-mono text-[11px] text-md-on-warning-container">
                          {selectedCheck.trial.warnings.map((w, i) => (
                            <li key={i} className="break-words">{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {selectedCheck.trial.stderr && (
                      <div className="mt-2">
                        <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">{t("diag.stderr")}</div>
                        <pre className="max-h-56 overflow-auto rounded-xl bg-md-terminal-bg p-2.5 font-mono text-[11px] text-md-terminal-fg">
                          {selectedCheck.trial.stderr}
                        </pre>
                      </div>
                    )}
                  </CheckSection>
                </div>
              ) : (
                <div className="py-8 text-center text-xs text-md-on-surface-variant">{t("diag.selectCheck")}</div>
              )}
            </TonalCard>}
          </div>
        </div>
      )}

      {subTab === "admins" && (
        <div className="space-y-4">
          <TonalCard tone="low" className="w-full">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-md-on-surface">
                <Shield className="h-4 w-4 text-md-primary" /> {t("diag.imAdmins")}
              </div>
              <Button variant="filled" size="s" icon={iconHtml(KeyRound, 15)} onClick={() => void handleCreateAdminToken()}>
                {t("diag.createAdminToken")}
              </Button>
            </div>
          </TonalCard>
          {newAdminToken && (
            <div className="rounded-2xl bg-md-success-container p-4 text-xs text-md-on-success-container">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4" /> {t("diag.adminTokenCreated", { expiresAt: newAdminToken.expiresAt })}
              </div>
              <code className="mt-2 block overflow-x-auto rounded-xl bg-md-terminal-bg px-3.5 py-2.5 font-mono text-[#96ccff]">
                {newAdminToken.token}
              </code>
            </div>
          )}

          <ResponsiveTable
            rows={admins}
            rowKey={(a) => a.identity}
            renderCard={(a) => (
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="break-all font-mono font-semibold text-md-on-surface">{a.identity}</span>
                  {!a.builtin && (
                    <Button
                      variant="tonal"
                      size="xs"
                      icon={iconHtml(Trash2, 13)}
                      className="mtrl-danger-button"
                      onClick={() => setConfirmAction({ kind: "revokeAdmin", id: a.identity })}
                    >
                      {t("diag.revoke")}
                    </Button>
                  )}
                </div>
                <div className="text-md-on-surface-variant">{t("diag.displayName")}{a.displayName || "—"}</div>
                <div className="break-all font-mono text-[11px] text-md-on-surface-variant">
                  {t("diag.notifyThread")}{a.notifyThread || "—"}
                </div>
                <div className="font-mono text-[11px] text-md-on-surface-variant">
                  {t("diag.addedAt")}{a.builtin ? t("diag.builtin") : formatTime(a.addedAt)}
                </div>
              </div>
            )}
            columns={[
              { header: t("diag.col.identity"), tdClassName: "font-mono font-semibold text-md-on-surface", render: (a) => a.identity },
              { header: t("diag.col.displayName"), tdClassName: "text-md-on-surface", render: (a) => a.displayName || "—" },
              { header: t("diag.col.notifyThread"), tdClassName: "font-mono text-md-on-surface-variant", render: (a) => a.notifyThread || "—" },
              { header: t("diag.col.addedAt"), tdClassName: "font-mono text-md-on-surface-variant", render: (a) => (a.builtin ? t("diag.builtin") : formatTime(a.addedAt)) },
              {
                header: t("diag.col.actions"),
                thClassName: "text-right",
                tdClassName: "text-right",
                render: (a) =>
                  !a.builtin && (
                    <Button
                      variant="tonal"
                      size="xs"
                      icon={iconHtml(Trash2, 13)}
                      className="mtrl-danger-button"
                      onClick={() => setConfirmAction({ kind: "revokeAdmin", id: a.identity })}
                    >
                      {t("diag.revoke")}
                    </Button>
                  ),
              },
            ]}
          />
        </div>
      )}

      {subTab === "passkeys" && (
        <div className="space-y-4">
          <TonalCard tone="low" className="w-full">
            <div className="flex items-center gap-2 text-sm font-semibold text-md-on-surface">
              <Fingerprint className="h-4 w-4 text-md-primary" /> {t("diag.passkeysRegistered", { count: passkeys.length })}
            </div>
            <p className="mt-1 text-xs text-md-on-surface-variant">
              {t("diag.passkeysDesc")}
            </p>
          </TonalCard>

          <ResponsiveTable
            rows={passkeys}
            rowKey={(pk) => pk.keyId}
            emptyText={t("diag.emptyPasskeys")}
            renderCard={(pk) => (
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{pk.keyId}</span>
                  <Button
                    variant="tonal"
                    size="xs"
                    icon={iconHtml(Trash2, 13)}
                    className="mtrl-danger-button"
                    onClick={() => setConfirmAction({ kind: "revokePasskey", id: pk.keyId })}
                  >
                    {t("diag.revoke")}
                  </Button>
                </div>
                <div className="text-md-on-surface">{pk.name}</div>
                <div className="flex flex-wrap justify-between gap-1 font-mono text-[11px] text-md-on-surface-variant">
                  <span>{t("diag.registered")}{formatTime(pk.createdAt)}</span>
                  <span>{t("diag.lastUsed")}{formatTime(pk.lastUsedAt)}</span>
                </div>
              </div>
            )}
            columns={[
              { header: t("diag.col.id"), tdClassName: "font-mono font-semibold text-md-on-surface", render: (pk) => pk.keyId },
              { header: t("diag.col.deviceName"), tdClassName: "text-md-on-surface", render: (pk) => pk.name },
              { header: t("diag.col.createdAt"), tdClassName: "font-mono text-md-on-surface-variant", render: (pk) => formatTime(pk.createdAt) },
              { header: t("diag.col.lastUsedAt"), tdClassName: "font-mono text-md-on-surface-variant", render: (pk) => formatTime(pk.lastUsedAt) },
              {
                header: t("diag.col.actions"),
                thClassName: "text-right",
                tdClassName: "text-right",
                render: (pk) => (
                  <Button
                    variant="tonal"
                    size="xs"
                    icon={iconHtml(Trash2, 13)}
                    className="mtrl-danger-button"
                    onClick={() => setConfirmAction({ kind: "revokePasskey", id: pk.keyId })}
                  >
                    {t("diag.revoke")}
                  </Button>
                ),
              },
            ]}
          />
        </div>
      )}

      <Dialog
        open={diffModalOpen}
        headline={t("diag.diffTitle")}
        size="large"
        closeButton
        onClose={() => setDiffModalOpen(false)}
        actions={
          <Button variant="text" onClick={() => setDiffModalOpen(false)}>
            {t("common.close")}
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <TextField
              variant="filled"
              density="compact"
              label={t("diag.baseRef")}
              value={diffRef}
              className="w-full sm:w-44"
              onInput={(e) => setDiffRef(e.detail.value)}
            />
            <TextField
              variant="filled"
              density="compact"
              label={t("diag.compareRef")}
              value={diffRef2}
              className="w-full sm:w-60"
              onInput={(e) => setDiffRef2(e.detail.value)}
            />
            <Button
              variant="filled"
              size="s"
              disabled={diffLoading}
              loading={diffLoading}
              icon={iconHtml(GitCompare, 15)}
              onClick={() => void loadDiff(diffRef, diffRef2)}
            >
              {diffLoading ? t("common.loading") : t("diag.compare")}
            </Button>
          </div>
          {diffLoading && (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-xs text-md-on-surface-variant">
              <LoadingIndicator />
              <span>{t("diag.loadingDiff")}</span>
            </div>
          )}
          {!diffLoading && diffError && <AlertBanner className="py-3">{diffError}</AlertBanner>}
          {!diffLoading && !diffError && diffData && <DiffViewer unified={diffData.unified} stat={diffData.stat} />}
        </div>
      </Dialog>

      <ConfirmModal
        open={confirmModalCopy !== null}
        title={confirmModalCopy?.title ?? ""}
        description={confirmModalCopy?.description ?? ""}
        confirmLabel={confirmModalCopy?.confirmLabel ?? t("common.confirm")}
        danger
        busy={busy}
        onConfirm={runConfirm}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
};

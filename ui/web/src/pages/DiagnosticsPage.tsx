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

type SubTab = "snapshots" | "classifier" | "checks" | "admins" | "passkeys";
type ConfirmAction =
  | { kind: "rollback"; ref: string }
  | { kind: "revokeAdmin"; id: string }
  | { kind: "revokePasskey"; id: string };

const CHECKS_PAGE_SIZE = 10;
const TABS: Array<[SubTab, string]> = [
  ["snapshots", "快照与差异"],
  ["classifier", "分类器决策"],
  ["checks", "检查报告"],
  ["admins", "IM 管理员"],
  ["passkeys", "Passkey 设备"],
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
  const [checks, setChecks] = useState<CheckReport[]>([]);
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
      setSelectedCheck(rep);
      setChecksPage(1);
      await loadCurrent();
    } catch (e) {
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

  const checksPageData = useMemo(() => paginate(checks, checksPage, CHECKS_PAGE_SIZE), [checks, checksPage]);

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
      ? { title: `回滚至快照 ${confirmAction.ref}`, description: "将恢复工作区与配置到该快照状态并重启 Agent。", confirmLabel: "确认回滚" }
      : confirmAction.kind === "revokeAdmin"
        ? { title: `撤销管理员 ${confirmAction.id}`, description: "撤销后该身份将失去 IM 管理命令权限。", confirmLabel: "确认撤销" }
        : { title: `撤销 Passkey ${confirmAction.id}`, description: "撤销后该 Passkey 无法继续登录，关联的活跃会话将立即失效。", confirmLabel: "确认撤销" }
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <Tabs
            variant="secondary"
            scrollable={!isSm}
            ariaLabel="诊断模块"
            value={subTab}
            onChange={(e) => {
              const next = e.detail.value as SubTab | null;
              if (next && TABS.some(([id]) => id === next)) setSubTab(next);
            }}
          >
            {TABS.map(([id, label]) => (
              <Tab key={id} value={id} label={label} />
            ))}
          </Tabs>
        </div>
        <Button variant="tonal" size="xs" icon={iconHtml(RefreshCw, 14)} onClick={() => void loadCurrent()}>
          刷新
        </Button>
      </div>

      {notice && <AlertBanner tone="success">{notice}</AlertBanner>}
      {error && <AlertBanner>{error}</AlertBanner>}

      {subTab === "snapshots" && (
        <div className="space-y-4">
          <TonalCard tone="container" className="w-full">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-md-on-surface-variant">
              <span>
                当前运行：<strong className="font-mono text-md-on-surface">{snapshots?.Running || "—"}</strong>
              </span>
              <span>
                last-good：<strong className="font-mono text-md-on-surface">{snapshots?.LastGood || "—"}</strong>
              </span>
              <span>
                默认回滚目标：<strong className="font-mono text-md-on-surface">{snapshots?.DefaultTarget || "—"}</strong>
              </span>
            </div>
          </TonalCard>

          <ResponsiveTable
            rows={snapshots?.Entries ?? []}
            rowKey={(e) => e.Ref}
            emptyText="暂无快照记录"
            renderCard={(e) => (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{e.Ref}</span>
                  <span className="font-mono text-[11px] text-md-on-surface-variant">{formatTime(e.Time)}</span>
                </div>
                <div className="text-md-on-surface">{e.Summary}</div>
                <div className="font-mono text-[11px] text-md-on-surface-variant">发起者：{e.Requester || "—"}</div>
                <div className="flex items-center gap-2 pt-1">
                  <Button variant="tonal" size="xs" icon={iconHtml(GitCompare, 14)} onClick={() => openSnapshotDiff(e.Ref)}>
                    差异
                  </Button>
                  <Button
                    variant="tonal"
                    size="xs"
                    icon={iconHtml(RotateCcw, 14)}
                    className="mtrl-danger-button"
                    onClick={() => setConfirmAction({ kind: "rollback", ref: e.Ref })}
                  >
                    回滚
                  </Button>
                </div>
              </div>
            )}
            columns={[
              { header: "引用", tdClassName: "whitespace-nowrap font-mono font-semibold text-md-on-surface", render: (e) => e.Ref },
              { header: "时间", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (e) => formatTime(e.Time) },
              { header: "摘要", tdClassName: "text-md-on-surface", render: (e) => e.Summary },
              { header: "发起者", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (e) => e.Requester || "—" },
              {
                header: "操作",
                thClassName: "whitespace-nowrap text-right",
                tdClassName: "whitespace-nowrap text-right",
                render: (e) => (
                  <div className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <Button variant="tonal" size="xs" icon={iconHtml(GitCompare, 13)} onClick={() => openSnapshotDiff(e.Ref)}>
                      差异
                    </Button>
                    <Button
                      variant="tonal"
                      size="xs"
                      icon={iconHtml(RotateCcw, 13)}
                      className="mtrl-danger-button"
                      onClick={() => setConfirmAction({ kind: "rollback", ref: e.Ref })}
                    >
                      回滚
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
              ariaLabel="决策过滤"
              value={decisionFilter}
              onChange={(e) => {
                const next = e.detail.value;
                if (next === "all" || next === "allow" || next === "deny") setDecisionFilter(next);
              }}
            >
              <ButtonGroupItem value="all" label="全部" />
              <ButtonGroupItem value="allow" label="仅放行" />
              <ButtonGroupItem value="deny" label="仅拒绝" />
            </ButtonGroup>
            <div className="w-full sm:w-64">
              <Search
                placeholder="搜索工具名或理由..."
                value={decisionSearch}
                className="w-full"
                onInput={(e) => setDecisionSearch((e.detail as { value?: string })?.value ?? "")}
              />
            </div>
          </div>

          <ResponsiveTable
            rows={filteredDecisions}
            rowKey={(_, i) => i}
            emptyText="暂无匹配决策记录"
            renderCard={(d) => (
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-md-on-surface">{String(d.tool ?? "—")}</span>
                  <StatusBadge value={String(d.decision ?? "")} />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-md-on-surface-variant">
                  <span>依据：{String(d.basis ?? "—")}</span>
                  <span>{formatTime(String(d.time ?? ""))}</span>
                </div>
                {Boolean(d.reason) && (
                  <div className="leading-relaxed text-md-on-surface-variant">{String(d.reason)}</div>
                )}
              </div>
            )}
            columns={[
              { header: "时间", thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (d) => formatTime(String(d.time ?? "")) },
              { header: "工具", thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono font-semibold text-md-on-surface", render: (d) => String(d.tool ?? "—") },
              { header: "决策", thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap", render: (d) => <StatusBadge value={String(d.decision ?? "")} /> },
              { header: "依据", thClassName: "whitespace-nowrap", tdClassName: "whitespace-nowrap font-mono text-md-on-surface-variant", render: (d) => String(d.basis ?? "—") },
              { header: "理由", tdClassName: "text-md-on-surface", render: (d) => String(d.reason ?? "") },
            ]}
          />
          <div className="text-right text-[11px] text-md-on-surface-variant">仅展示最近 30 条决策记录</div>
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
              {runningCheck ? "正在执行检查..." : "立即运行检查"}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <TonalCard tone="low" className="w-full">
              <div className="space-y-1">
                {checks.length === 0 ? (
                  <div className="p-6 text-center text-xs text-md-on-surface-variant">暂无历史检查报告</div>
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
                      <StatusBadge value={c.passed ? "completed" : "error"} label={c.passed ? "通过" : "未通过"} />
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
            </TonalCard>
            <TonalCard tone="low" className="w-full lg:col-span-2">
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
                      label={selectedCheck.passed ? "通过" : "未通过"}
                    />
                  </div>

                  <CheckSection
                    title="位置检查"
                    badge={
                      <StatusBadge
                        value={selectedCheck.location.passed ? "completed" : "error"}
                        label={selectedCheck.location.passed ? "通过" : "失败"}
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
                    title="类型检查"
                    badge={
                      <StatusBadge
                        value={!selectedCheck.typecheck.ran ? "idle" : selectedCheck.typecheck.passed ? "completed" : "error"}
                        label={!selectedCheck.typecheck.ran ? "未运行" : selectedCheck.typecheck.passed ? "通过" : "失败"}
                      />
                    }
                  >
                    {selectedCheck.typecheck.ran &&
                      (selectedCheck.typecheck.errors?.length ?? 0) === 0 &&
                      selectedCheck.typecheck.passed && (
                        <p className="mt-2 text-md-on-surface-variant">未发现类型错误。</p>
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
                    title="试运行"
                    badge={
                      <div className="flex items-center gap-1.5">
                        {selectedCheck.trial.timedOut && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-md-warning-container px-2.5 py-0.5 text-[11px] font-medium text-md-on-warning-container">
                            <AlertTriangle className="h-3 w-3" /> 超时
                          </span>
                        )}
                        <StatusBadge
                          value={!selectedCheck.trial.ran ? "idle" : selectedCheck.trial.passed ? "completed" : "error"}
                          label={!selectedCheck.trial.ran ? "未运行" : selectedCheck.trial.passed ? "通过" : "失败"}
                        />
                      </div>
                    }
                  >
                    {selectedCheck.trial.ran &&
                      selectedCheck.trial.passed &&
                      (selectedCheck.trial.extensionErrors?.length ?? 0) === 0 &&
                      (selectedCheck.trial.warnings?.length ?? 0) === 0 &&
                      !selectedCheck.trial.stderr && (
                        <p className="mt-2 text-md-on-surface-variant">试运行通过，无扩展错误或警告。</p>
                      )}
                    {(selectedCheck.trial.extensionErrors?.length ?? 0) > 0 && (
                      <div className="mt-2 space-y-2">
                        <div className="text-[11px] font-medium text-md-error">扩展错误</div>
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
                        <div className="text-[11px] font-medium text-md-warning">警告</div>
                        <ul className="space-y-1 rounded-xl bg-md-warning-container/70 p-2.5 font-mono text-[11px] text-md-on-warning-container">
                          {selectedCheck.trial.warnings.map((w, i) => (
                            <li key={i} className="break-words">{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {selectedCheck.trial.stderr && (
                      <div className="mt-2">
                        <div className="mb-1 text-[11px] font-medium text-md-on-surface-variant">标准错误输出</div>
                        <pre className="max-h-56 overflow-auto rounded-xl bg-md-terminal-bg p-2.5 font-mono text-[11px] text-md-terminal-fg">
                          {selectedCheck.trial.stderr}
                        </pre>
                      </div>
                    )}
                  </CheckSection>
                </div>
              ) : (
                <div className="py-8 text-center text-xs text-md-on-surface-variant">选择检查报告查看详情</div>
              )}
            </TonalCard>
          </div>
        </div>
      )}

      {subTab === "admins" && (
        <div className="space-y-4">
          <TonalCard tone="low" className="w-full">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-md-on-surface">
                <Shield className="h-4 w-4 text-md-primary" /> IM 平台管理员
              </div>
              <Button variant="filled" size="s" icon={iconHtml(KeyRound, 15)} onClick={() => void handleCreateAdminToken()}>
                生成管理员绑定令牌
              </Button>
            </div>
          </TonalCard>
          {newAdminToken && (
            <div className="rounded-2xl bg-md-success-container p-4 text-xs text-md-on-success-container">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4" /> 已生成管理员令牌（到期时间：{newAdminToken.expiresAt}）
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
                      撤销
                    </Button>
                  )}
                </div>
                <div className="text-md-on-surface-variant">显示名：{a.displayName || "—"}</div>
                <div className="break-all font-mono text-[11px] text-md-on-surface-variant">
                  通知讨论串：{a.notifyThread || "—"}
                </div>
                <div className="font-mono text-[11px] text-md-on-surface-variant">
                  添加时间：{a.builtin ? "内置" : formatTime(a.addedAt)}
                </div>
              </div>
            )}
            columns={[
              { header: "身份", tdClassName: "font-mono font-semibold text-md-on-surface", render: (a) => a.identity },
              { header: "显示名", tdClassName: "text-md-on-surface", render: (a) => a.displayName || "—" },
              { header: "通知讨论串", tdClassName: "font-mono text-md-on-surface-variant", render: (a) => a.notifyThread || "—" },
              { header: "添加时间", tdClassName: "font-mono text-md-on-surface-variant", render: (a) => (a.builtin ? "内置" : formatTime(a.addedAt)) },
              {
                header: "操作",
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
                      撤销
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
              <Fingerprint className="h-4 w-4 text-md-primary" /> 已注册的 Passkey 设备（{passkeys.length}）
            </div>
            <p className="mt-1 text-xs text-md-on-surface-variant">
              撤销任意 Passkey 后，该设备绑定的全部活跃浏览器会话与 WebSocket 连接会立即断开。
            </p>
          </TonalCard>

          <ResponsiveTable
            rows={passkeys}
            rowKey={(pk) => pk.keyId}
            emptyText="暂无已注册的 Passkey 设备"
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
                    撤销
                  </Button>
                </div>
                <div className="text-md-on-surface">{pk.name}</div>
                <div className="flex flex-wrap justify-between gap-1 font-mono text-[11px] text-md-on-surface-variant">
                  <span>注册：{formatTime(pk.createdAt)}</span>
                  <span>最近：{formatTime(pk.lastUsedAt)}</span>
                </div>
              </div>
            )}
            columns={[
              { header: "标识", tdClassName: "font-mono font-semibold text-md-on-surface", render: (pk) => pk.keyId },
              { header: "设备名称", tdClassName: "text-md-on-surface", render: (pk) => pk.name },
              { header: "注册时间", tdClassName: "font-mono text-md-on-surface-variant", render: (pk) => formatTime(pk.createdAt) },
              { header: "最近使用", tdClassName: "font-mono text-md-on-surface-variant", render: (pk) => formatTime(pk.lastUsedAt) },
              {
                header: "操作",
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
                    撤销
                  </Button>
                ),
              },
            ]}
          />
        </div>
      )}

      <Dialog
        open={diffModalOpen}
        headline="快照差异"
        size="large"
        closeButton
        onClose={() => setDiffModalOpen(false)}
        actions={
          <Button variant="text" onClick={() => setDiffModalOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <TextField
              variant="filled"
              density="compact"
              label="基准快照 ref"
              value={diffRef}
              className="w-full sm:w-44"
              onInput={(e) => setDiffRef(e.detail.value)}
            />
            <TextField
              variant="filled"
              density="compact"
              label="对比快照 ref2（留空与父提交比较）"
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
              {diffLoading ? "加载中..." : "比较"}
            </Button>
          </div>
          {diffLoading && (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-xs text-md-on-surface-variant">
              <LoadingIndicator />
              <span>正在加载差异...</span>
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
        confirmLabel={confirmModalCopy?.confirmLabel ?? "确认"}
        danger
        busy={busy}
        onConfirm={runConfirm}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
};

import React, { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Fingerprint, GitCompare, KeyRound, Play, RefreshCw, RotateCcw, Shield, Trash2 } from "lucide-react";
import { apiRequest, formatTime } from "../api/client";
import type { AdminInfo, CheckReport, PasskeyRecord, SnapshotListing } from "../api/types";
import { StatusBadge } from "../components/Badges";
import { ConfirmModal } from "../components/ConfirmModal";
import { DiffViewer } from "../components/DiffViewer";

type SubTab = "snapshots" | "classifier" | "exits" | "checks" | "admins" | "passkeys";

export const DiagnosticsPage: React.FC = () => {
  const [subTab, setSubTab] = useState<SubTab>("snapshots");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Snapshots
  const [snapshots, setSnapshots] = useState<SnapshotListing | null>(null);
  const [diffRef, setDiffRef] = useState("");
  const [diffRef2, setDiffRef2] = useState("");
  const [diffData, setDiffData] = useState<{ stat: string; unified: string } | null>(null);
  const [rollbackRef, setRollbackRef] = useState<string | null>(null);

  // Classifier
  const [decisions, setDecisions] = useState<Array<Record<string, unknown>>>([]);
  const [decisionFilter, setDecisionFilter] = useState<"all" | "allow" | "deny">("all");
  const [decisionSearch, setDecisionSearch] = useState("");

  // Exits
  const [exits, setExits] = useState<Array<Record<string, unknown>>>([]);

  // Checks
  const [checks, setChecks] = useState<CheckReport[]>([]);
  const [selectedCheck, setSelectedCheck] = useState<CheckReport | null>(null);
  const [runningCheck, setRunningCheck] = useState(false);

  // Admins
  const [admins, setAdmins] = useState<AdminInfo[]>([]);
  const [newAdminToken, setNewAdminToken] = useState<{ token: string; expiresAt: string } | null>(null);
  const [revokeAdmin, setRevokeAdmin] = useState<string | null>(null);

  // Passkeys
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>([]);
  const [revokePasskeyId, setRevokePasskeyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadCurrent = useCallback(async () => {
    setError(null);
    try {
      if (subTab === "snapshots") {
        const res = await apiRequest<SnapshotListing>("/snapshots");
        setSnapshots(res);
        if (!diffRef && res.Entries?.length) setDiffRef(res.Entries[0].Ref);
      } else if (subTab === "classifier") {
        const res = await apiRequest<{ decisions: Array<Record<string, unknown>> }>("/diagnostics/classifier?n=200");
        setDecisions(res.decisions ?? []);
      } else if (subTab === "exits") {
        const res = await apiRequest<{ exits: Array<Record<string, unknown>> }>("/diagnostics/exits?n=100");
        setExits(res.exits ?? []);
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
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [subTab, diffRef]);

  useEffect(() => {
    void loadCurrent();
  }, [loadCurrent]);

  const loadDiff = async (r1: string, r2: string) => {
    if (!r1) return;
    setError(null);
    try {
      const q = new URLSearchParams({ ref: r1 });
      if (r2) q.set("ref2", r2);
      const res = await apiRequest<{ stat: string; unified: string }>(`/snapshots/diff?${q.toString()}`);
      setDiffData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRunCheck = async () => {
    setRunningCheck(true);
    setError(null);
    try {
      const rep = await apiRequest<CheckReport>("/diagnostics/check", { method: "POST" });
      setSelectedCheck(rep);
      await loadCurrent();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningCheck(false);
    }
  };

  const handleCreateAdminToken = async () => {
    setError(null);
    try {
      const res = await apiRequest<{ token: string; expiresAt: string }>("/admins/token", { method: "POST", body: {} });
      setNewAdminToken(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const confirmRollback = async () => {
    if (!rollbackRef) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ text: string }>("/rollback", { method: "POST", body: { snapshot: rollbackRef } });
      setNotice(res.text);
      setRollbackRef(null);
      await loadCurrent();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmRevokeAdmin = async () => {
    if (!revokeAdmin) return;
    setBusy(true);
    try {
      await apiRequest(`/admins/${encodeURIComponent(revokeAdmin)}`, { method: "DELETE" });
      setRevokeAdmin(null);
      await loadCurrent();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmRevokePasskey = async () => {
    if (!revokePasskeyId) return;
    setBusy(true);
    try {
      await apiRequest(`/auth/passkeys/${encodeURIComponent(revokePasskeyId)}`, { method: "DELETE" });
      setRevokePasskeyId(null);
      await loadCurrent();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<[SubTab, string]> = [
    ["snapshots", "快照与差异"],
    ["classifier", "分类器决策"],
    ["exits", "进程退出记录"],
    ["checks", "检查报告"],
    ["admins", "IM 管理员"],
    ["passkeys", "Passkey 设备"],
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="flex flex-wrap gap-1.5">
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                subTab === id ? "bg-sky-600 text-white" : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={loadCurrent}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" /> 刷新
        </button>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {subTab === "snapshots" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-200 bg-white p-4 text-xs dark:border-slate-800 dark:bg-slate-900">
            <span>
              当前运行：<strong className="font-mono">{snapshots?.Running || "—"}</strong>
            </span>
            <span>
              last-good：<strong className="font-mono">{snapshots?.LastGood || "—"}</strong>
            </span>
            <span>
              默认回滚目标：<strong className="font-mono">{snapshots?.DefaultTarget || "—"}</strong>
            </span>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="px-4 py-2.5 font-medium">引用</th>
                  <th className="px-4 py-2.5 font-medium">时间</th>
                  <th className="px-4 py-2.5 font-medium">摘要</th>
                  <th className="px-4 py-2.5 font-medium">发起者</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {(snapshots?.Entries ?? []).map((e) => (
                  <tr key={e.Ref}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{e.Ref}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(e.Time)}</td>
                    <td className="px-4 py-2.5">{e.Summary}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{e.Requester || "—"}</td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setDiffRef(e.Ref);
                            setDiffRef2("");
                            void loadDiff(e.Ref, "");
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <GitCompare className="h-3 w-3" /> 差异
                        </button>
                        <button
                          type="button"
                          onClick={() => setRollbackRef(e.Ref)}
                          className="inline-flex items-center gap-1 rounded border border-rose-200 px-2 py-1 text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950/40"
                        >
                          <RotateCcw className="h-3 w-3" /> 回滚
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
              <input
                value={diffRef}
                onChange={(e) => setDiffRef(e.target.value)}
                placeholder="基准快照 ref"
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-950"
              />
              <span className="text-slate-400">→</span>
              <input
                value={diffRef2}
                onChange={(e) => setDiffRef2(e.target.value)}
                placeholder="对比快照 ref2（留空与父提交比较）"
                className="w-60 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-950"
              />
              <button
                type="button"
                onClick={() => loadDiff(diffRef, diffRef2)}
                className="rounded-lg bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-700"
              >
                查看统一差异
              </button>
            </div>
            {diffData && <DiffViewer unified={diffData.unified} stat={diffData.stat} />}
          </div>
        </div>
      )}

      {subTab === "classifier" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {(["all", "allow", "deny"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setDecisionFilter(f)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  decisionFilter === f ? "bg-sky-600 text-white" : "border border-slate-200 dark:border-slate-700"
                }`}
              >
                {f === "all" ? "全部" : f === "allow" ? "仅放行" : "仅拒绝"}
              </button>
            ))}
            <input
              value={decisionSearch}
              onChange={(e) => setDecisionSearch(e.target.value)}
              placeholder="搜索工具名或理由..."
              className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
            />
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="px-4 py-2.5">时间</th>
                  <th className="px-4 py-2.5">工具</th>
                  <th className="px-4 py-2.5">决策</th>
                  <th className="px-4 py-2.5">依据</th>
                  <th className="px-4 py-2.5">理由</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {[...decisions]
                  .reverse()
                  .filter((d) => decisionFilter === "all" || d.decision === decisionFilter)
                  .filter((d) => !decisionSearch.trim() || JSON.stringify(d).toLowerCase().includes(decisionSearch.trim().toLowerCase()))
                  .map((d, i) => (
                    <tr key={i}>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(String(d.time ?? ""))}</td>
                      <td className="px-4 py-2.5 font-mono font-semibold">{String(d.tool ?? "—")}</td>
                      <td className="px-4 py-2.5">
                        <StatusBadge value={String(d.decision ?? "")} />
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{String(d.basis ?? "—")}</td>
                      <td className="px-4 py-2.5">{String(d.reason ?? "")}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === "exits" && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                <th className="px-4 py-2.5">时间</th>
                <th className="px-4 py-2.5">退出码 / 信号</th>
                <th className="px-4 py-2.5">摘要</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {exits.length === 0 ? (
                <tr>
                  <td colSpan={3} className="px-4 py-8 text-center text-slate-400">
                    暂无 Agent 退出记录
                  </td>
                </tr>
              ) : (
                [...exits].reverse().map((ex, i) => (
                  <tr key={i}>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(String(ex.at ?? ""))}</td>
                    <td className="px-4 py-2.5 font-mono">
                      code={String(ex.code ?? "—")} signal={String(ex.signal ?? "—")}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">{JSON.stringify(ex).slice(0, 240)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "checks" && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              disabled={runningCheck}
              onClick={handleRunCheck}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" /> {runningCheck ? "正在执行检查..." : "立即运行检查"}
            </button>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <div className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {checks.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-400">暂无历史检查报告</div>
                ) : (
                  checks.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedCheck(c)}
                      className={`flex w-full items-center justify-between px-4 py-3 text-left text-xs ${
                        selectedCheck?.id === c.id ? "bg-sky-50 dark:bg-sky-500/15" : "hover:bg-slate-50 dark:hover:bg-slate-800/50"
                      }`}
                    >
                      <span className="font-mono font-medium">{c.id}</span>
                      <StatusBadge value={c.passed ? "completed" : "error"} label={c.passed ? "通过" : "未通过"} />
                    </button>
                  ))
                )}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-2 dark:border-slate-800 dark:bg-slate-900">
              {selectedCheck ? (
                <div className="space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-sm font-bold">{selectedCheck.id}</span>
                    <StatusBadge value={selectedCheck.passed ? "completed" : "error"} label={selectedCheck.passed ? "通过" : "未通过"} />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-slate-500">位置检查</div>
                      <div className="mt-1 font-semibold">{selectedCheck.location.passed ? "通过" : "失败"}</div>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-slate-500">类型检查</div>
                      <div className="mt-1 font-semibold">
                        {!selectedCheck.typecheck.ran ? "未运行" : selectedCheck.typecheck.passed ? "通过" : "失败"}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-slate-500">试运行</div>
                      <div className="mt-1 font-semibold">
                        {!selectedCheck.trial.ran ? "未运行" : selectedCheck.trial.passed ? "通过" : "失败"}
                      </div>
                    </div>
                  </div>
                  <pre className="max-h-96 overflow-auto rounded-lg bg-slate-50 p-3 font-mono text-[11px] dark:bg-slate-950">
                    {JSON.stringify(selectedCheck, null, 2)}
                  </pre>
                </div>
              ) : (
                <div className="text-center text-xs text-slate-400">选择检查报告查看详情</div>
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === "admins" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Shield className="h-4 w-4 text-sky-500" /> IM 平台管理员
            </div>
            <button
              type="button"
              onClick={handleCreateAdminToken}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
            >
              <KeyRound className="h-3.5 w-3.5" /> 生成管理员绑定令牌
            </button>
          </div>
          {newAdminToken && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs dark:border-emerald-900 dark:bg-emerald-950/40">
              <div className="flex items-center gap-1.5 font-semibold text-emerald-800 dark:text-emerald-200">
                <CheckCircle2 className="h-4 w-4" /> 已生成管理员令牌（到期时间：{newAdminToken.expiresAt}）
              </div>
              <code className="mt-2 block rounded bg-slate-900 px-3 py-2 font-mono text-sky-300">{newAdminToken.token}</code>
            </div>
          )}
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="px-4 py-2.5">身份</th>
                  <th className="px-4 py-2.5">显示名</th>
                  <th className="px-4 py-2.5">通知讨论串</th>
                  <th className="px-4 py-2.5">添加时间</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {admins.map((a) => (
                  <tr key={a.identity}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{a.identity}</td>
                    <td className="px-4 py-2.5">{a.displayName || "—"}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{a.notifyThread || "—"}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{a.builtin ? "内置" : formatTime(a.addedAt)}</td>
                    <td className="px-4 py-2.5 text-right">
                      {!a.builtin && (
                        <button
                          type="button"
                          onClick={() => setRevokeAdmin(a.identity)}
                          className="inline-flex items-center gap-1 rounded border border-rose-200 px-2 py-1 text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300"
                        >
                          <Trash2 className="h-3 w-3" /> 撤销
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === "passkeys" && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Fingerprint className="h-4 w-4 text-sky-500" /> 已注册的 Passkey 设备（{passkeys.length}）
            </div>
            <p className="mt-1 text-xs text-slate-500">撤销任意 Passkey 后，该设备绑定的全部活跃浏览器会话与 WebSocket 连接会立即断开。</p>
          </div>
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="px-4 py-2.5">标识</th>
                  <th className="px-4 py-2.5">设备名称</th>
                  <th className="px-4 py-2.5">注册时间</th>
                  <th className="px-4 py-2.5">最近使用</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {passkeys.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                      暂无已注册的 Passkey 设备
                    </td>
                  </tr>
                ) : (
                  passkeys.map((pk) => (
                    <tr key={pk.keyId}>
                      <td className="px-4 py-2.5 font-mono font-semibold">{pk.keyId}</td>
                      <td className="px-4 py-2.5">{pk.name}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(pk.createdAt)}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{formatTime(pk.lastUsedAt)}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => setRevokePasskeyId(pk.keyId)}
                          className="inline-flex items-center gap-1 rounded border border-rose-200 px-2 py-1 text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300"
                        >
                          <Trash2 className="h-3 w-3" /> 撤销
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ConfirmModal
        open={rollbackRef !== null}
        title={`回滚至快照 ${rollbackRef}`}
        description="将恢复工作区与配置到该快照状态并重启 Agent。"
        confirmLabel="确认回滚"
        danger
        busy={busy}
        onConfirm={confirmRollback}
        onCancel={() => setRollbackRef(null)}
      />

      <ConfirmModal
        open={revokeAdmin !== null}
        title={`撤销管理员 ${revokeAdmin}`}
        description="撤销后该身份将失去 IM 管理命令权限。"
        confirmLabel="确认撤销"
        danger
        busy={busy}
        onConfirm={confirmRevokeAdmin}
        onCancel={() => setRevokeAdmin(null)}
      />

      <ConfirmModal
        open={revokePasskeyId !== null}
        title={`撤销 Passkey ${revokePasskeyId}`}
        description="撤销后该 Passkey 无法继续登录，关联的活跃会话将立即失效。"
        confirmLabel="确认撤销"
        danger
        busy={busy}
        onConfirm={confirmRevokePasskey}
        onCancel={() => setRevokePasskeyId(null)}
      />
    </div>
  );
};

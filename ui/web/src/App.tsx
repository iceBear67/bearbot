import React, { useCallback, useEffect, useState } from "react";
import { Button, LoadingIndicator } from "material/react";
import { TonalCard } from "./components/TonalCard";
import { apiRequest, onUnauthorized } from "./api/client";
import type { AuthConfig, AuthMe } from "./api/types";
import { useWSStatus, useWSTopic, wsManager, type WSEvent } from "./api/ws";
import { isPageId, Layout, type PageId } from "./components/Layout";
import { errMsg } from "./hooks/errMsg";
import { useI18n } from "./i18n";
import { AuditLogsPage } from "./pages/AuditLogsPage";
import { DiagnosticsPage } from "./pages/DiagnosticsPage";
import { IncidentsPage } from "./pages/IncidentsPage";
import { LoginPage } from "./pages/LoginPage";
import { OverviewPage } from "./pages/OverviewPage";
import { SecretsPage } from "./pages/SecretsPage";
import { SessionPage } from "./pages/SessionPage";
import { SubagentsPage } from "./pages/SubagentsPage";
import { ThreadsPage } from "./pages/ThreadsPage";
import { WorkflowsPage } from "./pages/WorkflowsPage";

function routeFromLocation(): { page: PageId; workflowId: string | null } {
  const parts = window.location.pathname.replace(/^\/ui\/?/, "").split("/").filter(Boolean);
  const first = parts[0] ?? "";
  const page: PageId = isPageId(first) ? first : "overview";
  const workflowId = page === "workflows" && parts[1] ? decodeURIComponent(parts[1]) : null;
  return { page, workflowId };
}

export const App: React.FC = () => {
  const { t } = useI18n();
  const initialRoute = routeFromLocation();
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [me, setMe] = useState<AuthMe | null>(null);
  const [page, setPage] = useState<PageId>(initialRoute.page);
  const [targetSubagentId, setTargetSubagentId] = useState<string | null>(null);
  const [targetWorkflowId, setTargetWorkflowId] = useState<string | null>(initialRoute.workflowId);
  const [agentState, setAgentState] = useState("starting");
  const [bootErr, setBootErr] = useState<string | null>(null);
  const wsStatus = useWSStatus();

  const loadAuth = useCallback(async () => {
    try {
      const [cfg, session] = await Promise.all([
        apiRequest<AuthConfig>("/auth/config"),
        apiRequest<AuthMe>("/auth/me"),
      ]);
      setAuthConfig(cfg);
      setMe(session);
      setBootErr(null);
    } catch (e) {
      setBootErr(errMsg(e));
    }
  }, []);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

  const handleForceLogout = useCallback(() => {
    wsManager.stop();
    setMe({ authenticated: false });
    void apiRequest<AuthConfig>("/auth/config").then(setAuthConfig).catch(() => {});
  }, []);

  useEffect(() => {
    onUnauthorized(handleForceLogout);
    wsManager.setRevokedHandler(handleForceLogout);
  }, [handleForceLogout]);

  useEffect(() => {
    if (me?.authenticated) {
      wsManager.start();
    } else {
      wsManager.stop();
    }
    return () => wsManager.stop();
  }, [me?.authenticated]);

  useEffect(() => {
    if (!me?.authenticated) return;
    let active = true;
    apiRequest<{ agent: { state: string } }>("/overview")
      .then((res) => {
        if (active && res.agent?.state) setAgentState(res.agent.state);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [me?.authenticated]);

  const onAgentStateEvent = useCallback((ev: WSEvent) => {
    const payload = ev.data as { kind?: string; state?: string } | null;
    if (payload?.kind === "agent_state" && typeof payload.state === "string") {
      setAgentState(payload.state);
    }
  }, []);

  useWSTopic(me?.authenticated ? "overview" : null, onAgentStateEvent);

  useEffect(() => {
    const onPop = () => {
      const next = routeFromLocation();
      setPage(next.page);
      if (next.workflowId) setTargetWorkflowId(next.workflowId);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = (next: PageId) => {
    setPage(next);
    const targetUrl = next === "overview" ? "/ui" : `/ui/${next}`;
    if (window.location.pathname !== targetUrl) {
      window.history.pushState(null, "", targetUrl);
    }
  };

  const handleLogout = async () => {
    try {
      await apiRequest("/auth/logout", { method: "POST" });
    } finally {
      handleForceLogout();
    }
  };

  if (bootErr) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-md-surface p-6">
        <TonalCard tone="low" padding="lg" className="w-full max-w-md rounded-[28px]!">
          <div className="p-2 text-center">
            <div className="text-base font-medium text-md-error">{t("app.bootError")}</div>
            <p className="mt-2 text-xs leading-relaxed text-md-on-surface-variant">{bootErr}</p>
            <div className="mt-5">
              <Button variant="filled" onClick={loadAuth}>
                {t("common.retry")}
              </Button>
            </div>
          </div>
        </TonalCard>
      </div>
    );
  }

  if (!authConfig || !me) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-md-surface text-sm text-md-on-surface-variant">
        <LoadingIndicator />
        <span>{t("app.loading")}</span>
      </div>
    );
  }

  if (!me.authenticated) {
    return <LoginPage config={authConfig} onAuthenticated={() => void loadAuth()} />;
  }

  return (
    <Layout
      page={page}
      onNavigate={navigate}
      wsStatus={wsStatus}
      agentState={agentState}
      deviceName={me.deviceName}
      onLogout={handleLogout}
    >
      {page === "overview" && <OverviewPage onAgentState={setAgentState} />}
      {page === "threads" && <ThreadsPage />}
      {page === "session" && <SessionPage />}
      {page === "subagents" && (
        <SubagentsPage
          initialRunId={targetSubagentId}
          onConsumedInitial={() => setTargetSubagentId(null)}
          onOpenWorkflow={(workflowId) => {
            setTargetWorkflowId(workflowId);
            navigate("workflows");
          }}
        />
      )}
      {page === "workflows" && (
        <WorkflowsPage
          initialWorkflowId={targetWorkflowId}
          onConsumedInitial={() => setTargetWorkflowId(null)}
          onOpenSubagent={(runId) => {
            setTargetSubagentId(runId);
            navigate("subagents");
          }}
        />
      )}
      {page === "secrets" && <SecretsPage />}
      {page === "logs" && <AuditLogsPage />}
      {page === "incidents" && <IncidentsPage />}
      {page === "diagnostics" && <DiagnosticsPage />}
    </Layout>
  );
};

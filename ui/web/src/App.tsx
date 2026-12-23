import React, { useCallback, useEffect, useState } from "react";
import { Button, LoadingIndicator } from "material/react";
import { TonalCard } from "./components/TonalCard";
import { apiRequest, onUnauthorized } from "./api/client";
import type { AuthConfig, AuthMe } from "./api/types";
import { useWSStatus, useWSTopic, wsManager, type WSEvent } from "./api/ws";
import { Layout, type PageId } from "./components/Layout";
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

const VALID_PAGES: PageId[] = [
  "overview",
  "threads",
  "session",
  "subagents",
  "workflows",
  "secrets",
  "logs",
  "incidents",
  "diagnostics",
];

function pageFromLocation(): PageId {
  const path = window.location.pathname.replace(/^\/ui\/?/, "").split("/")[0] as PageId;
  return VALID_PAGES.includes(path) ? path : "overview";
}

export const App: React.FC = () => {
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [me, setMe] = useState<AuthMe | null>(null);
  const [page, setPage] = useState<PageId>(pageFromLocation);
  const [targetSubagentId, setTargetSubagentId] = useState<string | null>(null);
  const [targetWorkflowId, setTargetWorkflowId] = useState<string | null>(null);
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
      setBootErr(e instanceof Error ? e.message : String(e));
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
    const onPop = () => setPage(pageFromLocation());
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
            <div className="text-base font-medium text-md-error">无法连接 bearbot 后端</div>
            <p className="mt-2 text-xs leading-relaxed text-md-on-surface-variant">{bootErr}</p>
            <div className="mt-5">
              <Button variant="filled" onClick={loadAuth}>
                重试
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
        <span>正在加载控制台...</span>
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

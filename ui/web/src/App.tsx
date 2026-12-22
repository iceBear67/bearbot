import React, { useCallback, useEffect, useState } from "react";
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

const VALID_PAGES: PageId[] = ["overview", "threads", "session", "subagents", "secrets", "logs", "incidents", "diagnostics"];

function pageFromLocation(): PageId {
  const path = window.location.pathname.replace(/^\/ui\/?/, "").split("/")[0] as PageId;
  return VALID_PAGES.includes(path) ? path : "overview";
}

export const App: React.FC = () => {
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [me, setMe] = useState<AuthMe | null>(null);
  const [page, setPage] = useState<PageId>(pageFromLocation);
  const [agentState, setAgentState] = useState("starting");
  const [dark, setDark] = useState<boolean>(() => {
    const saved = window.localStorage.getItem("bearbot-ui-theme");
    if (saved === "dark") return true;
    if (saved === "light") return false;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  });
  const [bootErr, setBootErr] = useState<string | null>(null);
  const wsStatus = useWSStatus();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    window.localStorage.setItem("bearbot-ui-theme", dark ? "dark" : "light");
  }, [dark]);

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
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="max-w-md rounded-xl border border-rose-200 bg-white p-6 text-center shadow-sm dark:border-rose-900 dark:bg-slate-900">
          <div className="text-sm font-semibold text-rose-600 dark:text-rose-400">无法连接 bearbot 后端</div>
          <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">{bootErr}</p>
          <button
            type="button"
            onClick={loadAuth}
            className="mt-4 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-700"
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!authConfig || !me) {
    return <div className="flex min-h-screen items-center justify-center text-sm text-slate-500">正在加载控制台...</div>;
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
      dark={dark}
      onToggleTheme={() => setDark((d) => !d)}
      onLogout={handleLogout}
    >
      {page === "overview" && <OverviewPage onAgentState={setAgentState} />}
      {page === "threads" && <ThreadsPage />}
      {page === "session" && <SessionPage />}
      {page === "subagents" && <SubagentsPage />}
      {page === "secrets" && <SecretsPage />}
      {page === "logs" && <AuditLogsPage />}
      {page === "incidents" && <IncidentsPage />}
      {page === "diagnostics" && <DiagnosticsPage />}
    </Layout>
  );
};

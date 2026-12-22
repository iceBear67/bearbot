import React from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Cpu,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Moon,
  ScrollText,
  Sun,
  Wifi,
  WifiOff,
  Wrench,
} from "lucide-react";
import { StatusBadge } from "./Badges";
import type { WSStatus } from "../api/ws";

export type PageId = "overview" | "threads" | "session" | "subagents" | "secrets" | "logs" | "incidents" | "diagnostics";

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "overview", label: "运行总览", icon: LayoutDashboard },
  { id: "threads", label: "讨论串对话", icon: MessageSquare },
  { id: "session", label: "Pi 主会话", icon: Cpu },
  { id: "subagents", label: "子代理", icon: Bot },
  { id: "secrets", label: "凭据库", icon: KeyRound },
  { id: "logs", label: "日志", icon: ScrollText },
  { id: "incidents", label: "故障与恢复", icon: AlertTriangle },
  { id: "diagnostics", label: "诊断与快照", icon: Wrench },
];

interface LayoutProps {
  page: PageId;
  onNavigate: (page: PageId) => void;
  wsStatus: WSStatus;
  agentState: string;
  deviceName?: string;
  dark: boolean;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: React.ReactNode;
}

export const Layout: React.FC<LayoutProps> = ({
  page,
  onNavigate,
  wsStatus,
  agentState,
  deviceName,
  dark,
  onToggleTheme,
  onLogout,
  children,
}) => {
  return (
    <div className="flex h-screen overflow-hidden bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <aside className="flex w-56 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-4 dark:border-slate-800">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-600 text-white">
            <Activity className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight">bearbot</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">运维控制台</div>
          </div>
        </div>
        <nav className="flex-1 space-y-1 overflow-y-auto p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = page === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
        <div className="border-t border-slate-200 p-3 dark:border-slate-800">
          {deviceName && (
            <div className="mb-2 truncate px-2 text-xs text-slate-500 dark:text-slate-400" title={deviceName}>
              设备：{deviceName}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleTheme}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {dark ? "浅色" : "深色"}
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="flex items-center justify-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
              title="退出登录"
            >
              <LogOut className="h-3.5 w-3.5" />
              退出
            </button>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white/90 px-6 backdrop-blur-xs dark:border-slate-800 dark:bg-slate-900/90">
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {NAV_ITEMS.find((i) => i.id === page)?.label}
          </div>
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
              <span>Agent</span>
              <StatusBadge value={agentState || "stopped"} />
            </div>
            <div className="flex items-center gap-1.5 rounded-full border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700">
              {wsStatus === "connected" ? (
                <>
                  <Wifi className="h-3.5 w-3.5 text-emerald-500" />
                  <span className="text-emerald-700 dark:text-emerald-300">实时已连接</span>
                </>
              ) : wsStatus === "connecting" ? (
                <>
                  <Wifi className="h-3.5 w-3.5 animate-pulse text-amber-500" />
                  <span className="text-amber-700 dark:text-amber-300">正在连接</span>
                </>
              ) : (
                <>
                  <WifiOff className="h-3.5 w-3.5 text-rose-500" />
                  <span className="text-rose-700 dark:text-rose-300">连接断开</span>
                </>
              )}
            </div>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto p-6">{children}</main>
      </div>
    </div>
  );
};

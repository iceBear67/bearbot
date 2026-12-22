import React, { useState } from "react";
import {
  AlertTriangle,
  Bot,
  Cpu,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  MoreHorizontal,
  ScrollText,
  Wifi,
  WifiOff,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  AppBar,
  Button,
  IconButton,
  NavigationBar,
  NavigationBarItem,
  NavigationDrawer,
  NavigationDrawerItem,
  NavigationRail,
  NavigationRailItem,
} from "material/react";
import { StatusBadge } from "./Badges";
import { iconHtml } from "./iconHtml";
import { ThemeCycleButton, ThemeSegmentedControl } from "./ThemeSelector";
import type { WSStatus } from "../api/ws";

export type PageId =
  | "overview"
  | "threads"
  | "session"
  | "subagents"
  | "secrets"
  | "logs"
  | "incidents"
  | "diagnostics";

interface NavItem {
  id: PageId;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
}

const NAV_ITEMS: NavItem[] = [
  { id: "overview", label: "运行总览", shortLabel: "总览", icon: LayoutDashboard },
  { id: "threads", label: "讨论串对话", shortLabel: "讨论串", icon: MessageSquare },
  { id: "session", label: "Pi 主会话", shortLabel: "主会话", icon: Cpu },
  { id: "subagents", label: "子代理", shortLabel: "子代理", icon: Bot },
  { id: "secrets", label: "凭据库", shortLabel: "凭据库", icon: KeyRound },
  { id: "logs", label: "日志", shortLabel: "日志", icon: ScrollText },
  { id: "incidents", label: "故障与恢复", shortLabel: "故障", icon: AlertTriangle },
  { id: "diagnostics", label: "诊断与快照", shortLabel: "诊断", icon: Wrench },
];

const PRIMARY_MOBILE_PAGES: PageId[] = ["overview", "threads", "session", "subagents"];
const FULL_HEIGHT_PAGES = new Set<PageId>(["threads", "session", "subagents", "logs"]);

function isPageId(value: string | null | undefined): value is PageId {
  return NAV_ITEMS.some((item) => item.id === value);
}

interface LayoutProps {
  page: PageId;
  onNavigate: (page: PageId) => void;
  wsStatus: WSStatus;
  agentState: string;
  deviceName?: string;
  onLogout: () => void;
  children: React.ReactNode;
}

export const Layout: React.FC<LayoutProps> = ({
  page,
  onNavigate,
  wsStatus,
  agentState,
  deviceName,
  onLogout,
  children,
}) => {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const handleNavChange = (value: string | null | undefined) => {
    if (value === "__more__") {
      setDrawerOpen(true);
      return;
    }
    if (value === "__logout__") {
      setDrawerOpen(false);
      onLogout();
      return;
    }
    if (isPageId(value)) {
      onNavigate(value);
      setDrawerOpen(false);
    }
  };

  const currentNav = NAV_ITEMS.find((i) => i.id === page);
  const isFullHeightPage = FULL_HEIGHT_PAGES.has(page);
  const mobileBarValue = PRIMARY_MOBILE_PAGES.includes(page) ? page : "__more__";

  const statusTrailing = (
    <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
      <div className="flex items-center gap-1.5 text-xs text-md-on-surface-variant">
        <span className="hidden sm:inline">Agent</span>
        <StatusBadge value={agentState || "stopped"} />
      </div>

      <div
        className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium ${
          wsStatus === "connected"
            ? "bg-md-success-container text-md-on-success-container"
            : wsStatus === "connecting"
              ? "bg-md-warning-container text-md-on-warning-container"
              : "bg-md-error-container text-md-on-error-container"
        }`}
        title={wsStatus === "connected" ? "实时已连接" : wsStatus === "connecting" ? "正在连接" : "连接断开"}
      >
        {wsStatus === "connected" ? (
          <>
            <Wifi className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">实时已连接</span>
          </>
        ) : wsStatus === "connecting" ? (
          <>
            <Wifi className="h-3.5 w-3.5 shrink-0 animate-pulse" />
            <span className="hidden sm:inline">正在连接</span>
          </>
        ) : (
          <>
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">连接断开</span>
          </>
        )}
      </div>

      <ThemeCycleButton className="md:hidden" />
    </div>
  );

  return (
    <div className="flex h-dvh overflow-hidden bg-md-surface text-md-on-surface">
      {/* Desktop: Material Design 3 Expressive Expanded Navigation Rail */}
      <aside
        className="hidden w-[256px] shrink-0 flex-col bg-md-surface-container-low lg:flex"
        style={{ "--mtrl-sys-color-surface": "var(--mtrl-sys-color-surface-container-low)" } as React.CSSProperties}
      >
        <div className="flex h-16 shrink-0 items-center gap-3 px-5">
          <img
            src="/ui/icons/icon-192.png"
            alt="bearbot"
            className="h-10 w-10 shrink-0 rounded-2xl object-cover"
          />
          <div>
            <div className="text-base font-semibold tracking-tight text-md-on-surface">bearbot</div>
            <div className="text-[11px] text-md-on-surface-variant">运维控制台</div>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <NavigationRail
            expanded
            noToggle
            expandedWidth={256}
            value={page}
            ariaLabel="主导航"
            onChange={(e) => handleNavChange(e.detail.value)}
            style={{ paddingBlock: "8px 12px" } as React.CSSProperties}
          >
            {NAV_ITEMS.map((item) => (
              <NavigationRailItem
                key={item.id}
                value={item.id}
                label={item.label}
                icon={iconHtml(item.icon, 20)}
              />
            ))}
          </NavigationRail>
        </div>

        <div className="shrink-0 space-y-2.5 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {deviceName && (
            <div
              className="truncate rounded-2xl bg-md-surface-container-low px-3.5 py-2 text-xs text-md-on-surface-variant"
              title={deviceName}
            >
              设备：{deviceName}
            </div>
          )}
          <ThemeSegmentedControl />
          <Button
            variant="text"
            size="s"
            icon={iconHtml(LogOut, 16)}
            onClick={onLogout}
            className="w-full"
          >
            退出登录
          </Button>
        </div>
      </aside>

      {/* Tablet: Material Design 3 Collapsed Navigation Rail */}
      <aside
        className="hidden w-24 shrink-0 flex-col items-center bg-md-surface-container-low py-2 md:flex lg:hidden"
        style={{ "--mtrl-sys-color-surface": "var(--mtrl-sys-color-surface-container-low)" } as React.CSSProperties}
      >
        <div className="mb-1 flex h-12 items-center justify-center">
          <IconButton
            variant="standard"
            icon={iconHtml(Menu, 22)}
            ariaLabel="展开导航抽屉"
            title="展开导航抽屉"
            onClick={() => setDrawerOpen(true)}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NavigationRail
            noToggle
            collapsedWidth={96}
            value={page}
            ariaLabel="侧边导航栏"
            onChange={(e) => handleNavChange(e.detail.value)}
            style={{ paddingBlock: "4px 8px" } as React.CSSProperties}
          >
            {NAV_ITEMS.map((item) => (
              <NavigationRailItem
                key={item.id}
                value={item.id}
                label={item.shortLabel}
                icon={iconHtml(item.icon, 20)}
              />
            ))}
          </NavigationRail>
        </div>
        <div className="flex shrink-0 flex-col items-center gap-1.5 pt-2 pb-2">
          <ThemeCycleButton />
          <IconButton
            variant="standard"
            size="s"
            icon={iconHtml(LogOut, 18)}
            ariaLabel="退出登录"
            title="退出登录"
            onClick={onLogout}
          />
        </div>
      </aside>

      {/* Mobile & Tablet Modal Navigation Drawer */}
      <NavigationDrawer
        modal
        open={drawerOpen}
        value={page}
        headline={deviceName ? `bearbot · ${deviceName}` : "bearbot 控制台"}
        ariaLabel="导航菜单"
        onClose={() => setDrawerOpen(false)}
        onChange={(e) => handleNavChange(e.detail.value)}
      >
        {NAV_ITEMS.map((item) => (
          <NavigationDrawerItem
            key={item.id}
            value={item.id}
            label={item.label}
            icon={iconHtml(item.icon, 20)}
          />
        ))}
        <NavigationDrawerItem type="divider" />
        <NavigationDrawerItem value="__logout__" label="退出登录" icon={iconHtml(LogOut, 20)} />
      </NavigationDrawer>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-md-surface pt-[env(safe-area-inset-top)]">
        {/* Material Design 3 App Bar */}
        <div className="relative h-16 shrink-0">
          <AppBar
            type="small"
            noScroll
            headline={currentNav?.label ?? "bearbot"}
            ariaLabel="顶部应用栏"
            leading={
              <span className="md:hidden">
                <IconButton
                  variant="standard"
                  icon={iconHtml(Menu, 22)}
                  ariaLabel="打开导航菜单"
                  onClick={() => setDrawerOpen(true)}
                />
              </span>
            }
            trailing={statusTrailing}
          />
        </div>

        {/* Main View Area */}
        <main
          className={
            isFullHeightPage
              ? "flex min-h-0 flex-1 flex-col overflow-hidden bg-md-surface p-2 sm:p-4 lg:p-5"
              : "min-h-0 flex-1 overflow-y-auto bg-md-surface p-3 sm:p-5 lg:p-6"
          }
        >
          {children}
        </main>

        {/* Mobile: Material Design 3 Navigation Bar */}
        <div className="shrink-0 bg-md-surface-container pb-[env(safe-area-inset-bottom)] md:hidden">
          <NavigationBar
            value={mobileBarValue}
            ariaLabel="底部导航"
            onChange={(e) => handleNavChange(e.detail.value)}
          >
            {PRIMARY_MOBILE_PAGES.map((id) => {
              const item = NAV_ITEMS.find((x) => x.id === id)!;
              return (
                <NavigationBarItem
                  key={id}
                  value={id}
                  label={item.shortLabel}
                  icon={iconHtml(item.icon, 20)}
                />
              );
            })}
            <NavigationBarItem
              value="__more__"
              label="更多"
              icon={iconHtml(MoreHorizontal, 20)}
            />
          </NavigationBar>
        </div>
      </div>
    </div>
  );
};

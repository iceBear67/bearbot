import React, { useState } from "react";
import {
  AlertTriangle,
  Bot,
  Cpu,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  Languages,
  LogOut,
  Menu,
  MessageSquare,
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
  NavigationDrawer,
  NavigationDrawerItem,
  NavigationRail,
  NavigationRailItem,
} from "material/react";
import { StatusBadge } from "./Badges";
import { iconHtml } from "./iconHtml";
import { LanguageCycleButton } from "./LanguageSelector";
import { ThemeCycleButton } from "./ThemeSelector";
import type { WSStatus } from "../api/ws";
import { LOCALE_LABELS, useI18n, type MessageKey } from "../i18n";

export type PageId =
  | "overview"
  | "threads"
  | "session"
  | "subagents"
  | "workflows"
  | "secrets"
  | "logs"
  | "incidents"
  | "diagnostics";

interface NavItem {
  id: PageId;
  labelKey: MessageKey;
  shortLabelKey: MessageKey;
  icon: LucideIcon;
}

const NAV_ITEMS: NavItem[] = [
  { id: "overview", labelKey: "nav.overview", shortLabelKey: "nav.overviewShort", icon: LayoutDashboard },
  { id: "threads", labelKey: "nav.threads", shortLabelKey: "nav.threadsShort", icon: MessageSquare },
  { id: "session", labelKey: "nav.session", shortLabelKey: "nav.sessionShort", icon: Cpu },
  { id: "subagents", labelKey: "nav.subagents", shortLabelKey: "nav.subagents", icon: Bot },
  { id: "workflows", labelKey: "nav.workflows", shortLabelKey: "nav.workflows", icon: GitBranch },
  { id: "secrets", labelKey: "nav.secrets", shortLabelKey: "nav.secrets", icon: KeyRound },
  { id: "logs", labelKey: "nav.logs", shortLabelKey: "nav.logs", icon: ScrollText },
  { id: "incidents", labelKey: "nav.incidents", shortLabelKey: "nav.incidentsShort", icon: AlertTriangle },
  { id: "diagnostics", labelKey: "nav.diagnostics", shortLabelKey: "nav.diagnosticsShort", icon: Wrench },
];

const FULL_HEIGHT_PAGES = new Set<PageId>(["threads", "session", "subagents", "workflows", "logs"]);

export function isPageId(value: string | null | undefined): value is PageId {
  return NAV_ITEMS.some((item) => item.id === value);
}

const WS_BADGE: Record<WSStatus, { cls: string; key: MessageKey; icon: LucideIcon; iconCls?: string }> = {
  connected: { cls: "bg-md-success-container text-md-on-success-container", key: "ws.connected", icon: Wifi },
  connecting: { cls: "bg-md-warning-container text-md-on-warning-container", key: "ws.connecting", icon: Wifi, iconCls: "animate-pulse" },
  disconnected: { cls: "bg-md-error-container text-md-on-error-container", key: "ws.disconnected", icon: WifiOff },
};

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
  const { t, locale, toggleLocale } = useI18n();

  const handleNavChange = (value: string | null | undefined) => {
    if (value === "__logout__") {
      setDrawerOpen(false);
      onLogout();
      return;
    }
    if (value === "__lang__") {
      toggleLocale();
      return;
    }
    if (isPageId(value)) {
      onNavigate(value);
      setDrawerOpen(false);
    }
  };

  const currentNav = NAV_ITEMS.find((i) => i.id === page);
  const isFullHeightPage = FULL_HEIGHT_PAGES.has(page);
  const wsMeta = WS_BADGE[wsStatus];
  const WsIcon = wsMeta.icon;
  const wsLabel = t(wsMeta.key);

  const statusTrailing = (
    <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
      <div className="flex items-center gap-1.5 text-xs text-md-on-surface-variant">
        <span className="hidden sm:inline">Agent</span>
        <StatusBadge value={agentState || "stopped"} />
      </div>

      <div
        className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium ${wsMeta.cls}`}
        title={wsLabel}
      >
        <WsIcon className={`h-3.5 w-3.5 shrink-0 ${wsMeta.iconCls ?? ""}`} />
        <span className="hidden sm:inline">{wsLabel}</span>
      </div>

      <LanguageCycleButton showLabel={false} />
      <ThemeCycleButton />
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
            <div className="text-[11px] text-md-on-surface-variant">{t("layout.subtitle")}</div>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <NavigationRail
            expanded
            noToggle
            expandedWidth={256}
            value={page}
            ariaLabel={t("layout.mainNav")}
            onChange={(e) => handleNavChange(e.detail.value)}
            style={{ paddingBlock: "8px 12px" } as React.CSSProperties}
          >
            {NAV_ITEMS.map((item) => (
              <NavigationRailItem
                key={item.id}
                value={item.id}
                label={t(item.labelKey)}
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
              {t("layout.device", { name: deviceName })}
            </div>
          )}
          <LanguageCycleButton showLabel className="w-full" />
          <Button
            variant="text"
            size="s"
            icon={iconHtml(LogOut, 16)}
            onClick={onLogout}
            className="w-full"
          >
            {t("layout.logout")}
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
            ariaLabel={t("layout.expandDrawer")}
            title={t("layout.expandDrawer")}
            onClick={() => setDrawerOpen(true)}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NavigationRail
            noToggle
            collapsedWidth={96}
            value={page}
            ariaLabel={t("layout.sideNav")}
            onChange={(e) => handleNavChange(e.detail.value)}
            style={{ paddingBlock: "4px 8px" } as React.CSSProperties}
          >
            {NAV_ITEMS.map((item) => (
              <NavigationRailItem
                key={item.id}
                value={item.id}
                label={t(item.shortLabelKey)}
                icon={iconHtml(item.icon, 20)}
              />
            ))}
          </NavigationRail>
        </div>
        <div className="flex shrink-0 flex-col items-center gap-1.5 pt-2 pb-2">
          <LanguageCycleButton showLabel={false} />
          <IconButton
            variant="standard"
            size="s"
            icon={iconHtml(LogOut, 18)}
            ariaLabel={t("layout.logout")}
            title={t("layout.logout")}
            onClick={onLogout}
          />
        </div>
      </aside>

      {/* Mobile & Tablet Modal Navigation Drawer */}
      <NavigationDrawer
        modal
        open={drawerOpen}
        value={page}
        headline={deviceName ? `bearbot · ${deviceName}` : t("app.title")}
        ariaLabel={t("layout.drawerMenu")}
        onClose={() => setDrawerOpen(false)}
        onChange={(e) => handleNavChange(e.detail.value)}
      >
        {NAV_ITEMS.map((item) => (
          <NavigationDrawerItem
            key={item.id}
            value={item.id}
            label={t(item.labelKey)}
            icon={iconHtml(item.icon, 20)}
          />
        ))}
        <NavigationDrawerItem type="divider" />
        <NavigationDrawerItem
          value="__lang__"
          label={`${t("language.label")} · ${LOCALE_LABELS[locale]}`}
          icon={iconHtml(Languages, 20)}
        />
        <NavigationDrawerItem value="__logout__" label={t("layout.logout")} icon={iconHtml(LogOut, 20)} />
      </NavigationDrawer>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-md-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        {/* Material Design 3 App Bar */}
        <div className="relative h-16 shrink-0">
          <AppBar
            type="small"
            noScroll
            headline={currentNav ? t(currentNav.labelKey) : "bearbot"}
            ariaLabel={t("layout.appBar")}
            leading={
              <span className="md:hidden">
                <IconButton
                  variant="standard"
                  icon={iconHtml(Menu, 22)}
                  ariaLabel={t("layout.openMenu")}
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
      </div>
    </div>
  );
};

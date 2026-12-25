import React from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { Button, IconButton } from "material/react";
import { iconHtml } from "./iconHtml";
import { useTheme } from "../theme/ThemeProvider";
import type { ThemeMode } from "../theme/theme";
import { useI18n } from "../i18n";

const OPTIONS: Array<{ value: ThemeMode; labelKey: "theme.system" | "theme.light" | "theme.dark"; icon: LucideIcon }> = [
  { value: "system", labelKey: "theme.system", icon: Monitor },
  { value: "light", labelKey: "theme.light", icon: Sun },
  { value: "dark", labelKey: "theme.dark", icon: Moon },
];

export const ThemeCycleButton: React.FC<{ showLabel?: boolean; className?: string }> = ({
  showLabel = false,
  className = "",
}) => {
  const { mode, resolvedTheme, cycleMode } = useTheme();
  const { t } = useI18n();
  const current = OPTIONS.find((o) => o.value === mode) ?? OPTIONS[0];
  const currentLabel = t(current.labelKey);
  const tooltip =
    mode === "system"
      ? t("theme.tooltipSystem", { current: t(resolvedTheme === "dark" ? "theme.currentDark" : "theme.currentLight") })
      : t("theme.tooltip", { label: currentLabel });

  if (showLabel) {
    return (
      <Button
        variant="tonal"
        size="xs"
        icon={iconHtml(current.icon, 16)}
        ariaLabel={tooltip}
        title={tooltip}
        onClick={cycleMode}
        className={className}
      >
        {currentLabel}
      </Button>
    );
  }

  return (
    <IconButton
      variant="standard"
      size="s"
      icon={iconHtml(current.icon, 20)}
      ariaLabel={tooltip}
      title={tooltip}
      onClick={cycleMode}
      className={className}
    />
  );
};

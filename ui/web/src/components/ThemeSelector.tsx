import React from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { Button, IconButton } from "material/react";
import { iconHtml } from "./iconHtml";
import { useTheme } from "../theme/ThemeProvider";
import type { ThemeMode } from "../theme/theme";

const OPTIONS: Array<{ value: ThemeMode; label: string; icon: LucideIcon }> = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "light", label: "浅色主题", icon: Sun },
  { value: "dark", label: "深色主题", icon: Moon },
];

export const ThemeCycleButton: React.FC<{ showLabel?: boolean; className?: string }> = ({
  showLabel = false,
  className = "",
}) => {
  const { mode, resolvedTheme, cycleMode } = useTheme();
  const current = OPTIONS.find((o) => o.value === mode) ?? OPTIONS[0];
  const tooltip =
    mode === "system"
      ? `主题：跟随系统（当前${resolvedTheme === "dark" ? "深色" : "浅色"}），点击切换`
      : `主题：${current.label}，点击切换`;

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
        {current.label}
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

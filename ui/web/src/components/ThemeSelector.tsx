import React from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { Button, ButtonGroup, ButtonGroupItem, IconButton } from "material/react";
import { iconHtml } from "./iconHtml";
import { useTheme } from "../theme/ThemeProvider";
import type { ThemeMode } from "../theme/theme";

const OPTIONS: Array<{ value: ThemeMode; label: string; shortLabel: string; icon: LucideIcon }> = [
  { value: "system", label: "跟随系统", shortLabel: "自动", icon: Monitor },
  { value: "light", label: "浅色主题", shortLabel: "浅色", icon: Sun },
  { value: "dark", label: "深色主题", shortLabel: "深色", icon: Moon },
];

export const ThemeSegmentedControl: React.FC<{ className?: string }> = ({ className = "" }) => {
  const { mode, setMode } = useTheme();

  return (
    <ButtonGroup
      kind="connected"
      variant="tonal"
      selection="single"
      required
      size="xs"
      equalWidth
      ariaLabel="主题模式"
      value={mode}
      className={`w-full ${className}`}
      onChange={(e) => {
        const next = e.detail.value;
        if (next === "system" || next === "light" || next === "dark") {
          setMode(next);
        }
      }}
    >
      {OPTIONS.map((opt) => (
        <ButtonGroupItem
          key={opt.value}
          value={opt.value}
          label={opt.shortLabel}
          icon={iconHtml(opt.icon, 16)}
          ariaLabel={opt.label}
        />
      ))}
    </ButtonGroup>
  );
};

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

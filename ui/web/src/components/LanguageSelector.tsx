import React from "react";
import { Languages } from "lucide-react";
import { Button, IconButton } from "material/react";
import { iconHtml } from "./iconHtml";
import { LOCALE_LABELS, useI18n } from "../i18n";

export const LanguageCycleButton: React.FC<{ showLabel?: boolean; className?: string }> = ({
  showLabel = true,
  className = "",
}) => {
  const { locale, toggleLocale, t } = useI18n();
  const label = LOCALE_LABELS[locale];
  const tooltip = t("language.switchTo", { current: label });

  if (showLabel) {
    return (
      <Button
        variant="tonal"
        size="xs"
        icon={iconHtml(Languages, 15)}
        ariaLabel={tooltip}
        title={tooltip}
        onClick={toggleLocale}
        className={className}
      >
        {label}
      </Button>
    );
  }

  return (
    <IconButton
      variant="standard"
      size="s"
      icon={iconHtml(Languages, 18)}
      ariaLabel={tooltip}
      title={tooltip}
      onClick={toggleLocale}
      className={className}
    />
  );
};

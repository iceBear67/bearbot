import React from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "material/react";
import { iconHtml } from "./iconHtml";
import { useI18n } from "../i18n";

export const ScrollToBottomButton: React.FC<{
  visible: boolean;
  onClick: () => void;
  bottomClass?: string;
}> = ({ visible, onClick, bottomClass = "bottom-4" }) => {
  const { t } = useI18n();
  return visible ? (
    <div className={`absolute ${bottomClass} left-1/2 z-10 -translate-x-1/2`}>
      <Button variant="elevated" size="xs" icon={iconHtml(ArrowDown, 15)} onClick={onClick}>
        {t("scroll.bottom")}
      </Button>
    </div>
  ) : null;
};

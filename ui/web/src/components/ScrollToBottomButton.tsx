import React from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "material/react";
import { iconHtml } from "./iconHtml";

export const ScrollToBottomButton: React.FC<{
  visible: boolean;
  onClick: () => void;
  bottomClass?: string;
}> = ({ visible, onClick, bottomClass = "bottom-4" }) =>
  visible ? (
    <div className={`absolute ${bottomClass} left-1/2 z-10 -translate-x-1/2`}>
      <Button variant="elevated" size="xs" icon={iconHtml(ArrowDown, 15)} onClick={onClick}>
        回到底部
      </Button>
    </div>
  ) : null;

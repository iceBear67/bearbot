import React from "react";
import { Button, Dialog } from "material/react";

interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  children?: React.ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  description,
  confirmLabel = "确认",
  danger = false,
  busy = false,
  children,
  onConfirm,
  onCancel,
}) => {
  return (
    <Dialog
      open={open}
      headline={title}
      noCloseOnEscape={busy}
      noCloseOnScrimClick={busy}
      onClose={() => {
        if (!busy) onCancel();
      }}
      actions={
        <>
          <Button variant="text" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="filled"
            disabled={busy}
            loading={busy}
            className={danger ? "mtrl-danger-button" : undefined}
            onClick={onConfirm}
          >
            {busy ? "处理中..." : confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-md-on-surface-variant">{description}</p>
      {children && <div className="mt-4">{children}</div>}
    </Dialog>
  );
};

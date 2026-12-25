import React from "react";
import { Button, Dialog } from "material/react";
import { useI18n } from "../i18n";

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
  confirmLabel,
  danger = false,
  busy = false,
  children,
  onConfirm,
  onCancel,
}) => {
  const { t } = useI18n();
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
            {t("common.cancel")}
          </Button>
          <Button
            variant="filled"
            disabled={busy}
            loading={busy}
            className={danger ? "mtrl-danger-button" : undefined}
            onClick={onConfirm}
          >
            {busy ? t("common.processing") : (confirmLabel ?? t("common.confirm"))}
          </Button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-md-on-surface-variant">{description}</p>
      {children && <div className="mt-4">{children}</div>}
    </Dialog>
  );
};

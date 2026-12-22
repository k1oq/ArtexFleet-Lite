import React, { useEffect, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from './Modal';
import { BTN_DESTRUCTIVE, BTN_PRIMARY, BTN_SECONDARY } from './ui';

interface ConfirmModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
}

/**
 * macOS-style alert (alerts.md):
 *  - compact width, centered app mark / caution symbol, bold title, short informative text
 *  - Cancel on the leading side, the action on the trailing side (alerts.md › Buttons)
 *  - destructive confirmations use the red style and are never the default button;
 *    Esc always cancels (alerts.md › Buttons, "Provide alternative ways to cancel")
 *  - the caution symbol is shown only for destructive alerts (alerts.md › Desktop (macOS))
 */
export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = '确认执行',
  danger = true,
  busy = false,
}) => {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      // Never make a destructive button the default; focus Cancel instead.
      (danger ? cancelRef.current : confirmRef.current)?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, danger]);

  return (
    <Modal open={open} onClose={onClose} title={title} maxWidth="max-w-[320px]" bare>
      <div className="px-5 pt-6 pb-4 flex flex-col items-center text-center">
        {danger ? (
          <span className="relative w-14 h-14 mb-3.5 grid place-items-center" aria-hidden="true">
            <span className="absolute inset-0 rounded-[14px] bg-[linear-gradient(180deg,#3a3a3c,#1c1c1e)] shadow-[0_1px_2px_rgba(0,0,0,0.2)]" />
            <span className="relative w-3.5 h-3.5 rounded-full bg-white" />
            <span className="absolute -right-1.5 -bottom-1.5 w-7 h-7 rounded-full bg-surface dark:bg-elevated grid place-items-center">
              <AlertTriangle className="w-5 h-5 text-[var(--apple-orange)]" fill="currentColor" stroke="#fff" strokeWidth={1.8} />
            </span>
          </span>
        ) : (
          <span
            className="relative w-14 h-14 mb-3.5 grid place-items-center rounded-[14px] bg-[linear-gradient(180deg,#3a3a3c,#1c1c1e)] shadow-[0_1px_2px_rgba(0,0,0,0.2)]"
            aria-hidden="true"
          >
            <span className="w-3.5 h-3.5 rounded-full bg-white" />
          </span>
        )}
        <h3 className="text-[14px] leading-[19px] font-bold text-ink tracking-[-0.01em] break-words">{title}</h3>
        {message && (
          <p className="mt-1.5 text-[12px] leading-[17px] text-ink-secondary whitespace-pre-line break-words">{message}</p>
        )}
      </div>

      <div className="px-4 pb-4 grid grid-cols-2 gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onClose}
          disabled={busy}
          className={`h-8 text-[13px] font-medium inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
        >
          取消
        </button>
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={`h-8 px-2 text-[13px] inline-flex items-center justify-center whitespace-nowrap truncate ${
            danger ? BTN_DESTRUCTIVE : BTN_PRIMARY
          }`}
        >
          {busy ? '执行中…' : confirmLabel}
        </button>
      </div>
    </Modal>
  );
};

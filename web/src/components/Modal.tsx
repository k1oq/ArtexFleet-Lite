import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { registerTopEscapeHandler } from './AppleKit';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  maxWidth?: string;
  fixedHeight?: string;
  bodyClassName?: string;
  bare?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Centered sheet / dialog window (sheets.md, modality.md).
 * Opaque window surface; the title bar gains a hairline only after content
 * scrolls beneath it (scroll edge effect).
 */
export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = 'max-w-2xl',
  fixedHeight,
  bodyClassName = '',
  bare = false,
  footer,
  children,
}) => {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      setMounted(true);
      setScrolled(false);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => setVisible(true));
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }
    setVisible(false);
    const timer = window.setTimeout(() => setMounted(false), 220);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return registerTopEscapeHandler(() => onCloseRef.current());
  }, [open]);

  if (!mounted) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 transition-colors duration-200 ${
        visible ? 'bg-black/25 dark:bg-black/55' : 'bg-black/0'
      }`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title || '对话框'}
        className={`w-full ${maxWidth} ${
          fixedHeight || 'max-h-[90vh]'
        } bg-surface rounded-[18px] shadow-[0_0_0_0.5px_rgba(0,0,0,0.1),0_24px_64px_-12px_rgba(0,0,0,0.28),0_4px_12px_rgba(0,0,0,0.06)] dark:bg-elevated dark:shadow-[0_0_0_0.5px_rgba(255,255,255,0.12),0_28px_72px_-12px_rgba(0,0,0,0.75),inset_0_0.5px_0_rgba(255,255,255,0.08)] flex flex-col overflow-hidden transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
          visible ? 'opacity-100 scale-100 translate-y-0' : 'opacity-0 scale-[0.97] translate-y-1.5'
        }`}
      >
        {bare ? (
          children
        ) : (
          <>
            <div
              className={`flex items-start justify-between gap-3 pl-5 pr-4 pt-4 pb-3 shrink-0 transition-shadow duration-200 ${
                scrolled ? 'shadow-[0_0.5px_0_var(--separator)]' : ''
              }`}
            >
              <div className="min-w-0 pt-0.5">
                {title && (
                  <h3 className="text-[15px] leading-5 font-semibold tracking-[-0.01em] text-ink truncate">{title}</h3>
                )}
                {subtitle && <p className="text-[12px] leading-4 text-ink-muted mt-0.5">{subtitle}</p>}
              </div>
              <button
                type="button"
                onClick={() => onCloseRef.current()}
                aria-label="关闭"
                title="关闭 (Esc)"
                className="w-7 h-7 inline-flex items-center justify-center rounded-full bg-fill-3 text-ink-muted hover:text-ink hover:bg-fill-2 active:scale-95 transition shrink-0 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35"
              >
                <X className="w-3.5 h-3.5" strokeWidth={2.4} />
              </button>
            </div>
            <div
              onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 2)}
              className={`flex-1 min-h-0 px-5 pt-1 pb-5 overflow-y-auto scrollbar-stable ${bodyClassName}`.trim()}
            >
              {children}
            </div>
            {footer && <div className="px-5 py-3 apple-hairline-t shrink-0">{footer}</div>}
          </>
        )}
      </div>
    </div>
  );
};

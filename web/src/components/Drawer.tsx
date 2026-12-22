import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { registerTopEscapeHandler } from './AppleKit';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  headerExtra?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Inspector-style sheet that slides in from the trailing edge.
 *
 * Layering (liquid-glass.md › The two layers):
 *  - The header and footer are functional chrome → translucent `apple-glass-bar`
 *    overlays. The body scrolls *beneath* them so long content refracts through
 *    the bars, and a hairline appears only once content is under the bar
 *    (scroll edge effect, liquid-glass.md › Review checklist #6).
 *  - The body itself stays an opaque content surface.
 */
export const Drawer: React.FC<DrawerProps> = ({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = 'max-w-3xl',
  headerExtra,
  footer,
  children,
}) => {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const headerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [chrome, setChrome] = useState<{ top: number; bottom: number }>({ top: 64, bottom: 0 });
  const [scrolledTop, setScrolledTop] = useState(false);
  const [scrolledBottom, setScrolledBottom] = useState(false);
  const hasFooter = Boolean(footer);

  useEffect(() => {
    if (open) {
      setMounted(true);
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
    const timer = window.setTimeout(() => setMounted(false), 300);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return registerTopEscapeHandler(() => onCloseRef.current());
  }, [open]);

  const updateScrollEdges = () => {
    const el = bodyRef.current;
    if (!el) return;
    setScrolledTop(el.scrollTop > 2);
    setScrolledBottom(el.scrollHeight - el.clientHeight - el.scrollTop > 2);
  };

  useLayoutEffect(() => {
    if (!mounted) return;
    const measure = () => {
      const top = headerRef.current?.offsetHeight ?? 0;
      const bottom = footerRef.current?.offsetHeight ?? 0;
      setChrome((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
      updateScrollEdges();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    if (headerRef.current) ro.observe(headerRef.current);
    if (footerRef.current) ro.observe(footerRef.current);
    if (bodyRef.current) ro.observe(bodyRef.current);
    return () => ro.disconnect();
  }, [mounted, hasFooter]);

  if (!mounted) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-end transition-colors duration-300 ${
        visible ? 'bg-black/25 dark:bg-black/55' : 'bg-black/0'
      }`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative w-full ${maxWidth} h-full sm:h-[calc(100%-1rem)] sm:my-2 sm:mr-2 bg-surface sm:rounded-[16px] overflow-hidden shadow-[0_0_0_0.5px_rgba(0,0,0,0.08),-16px_0_48px_-12px_rgba(0,0,0,0.22)] dark:shadow-[0_0_0_0.5px_rgba(255,255,255,0.1),-20px_0_56px_-12px_rgba(0,0,0,0.7)] transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
          visible ? 'translate-x-0' : 'translate-x-[calc(100%+1rem)]'
        }`}
      >
        {/* Opaque content body — scrolls beneath the glass chrome */}
        <div
          ref={bodyRef}
          onScroll={updateScrollEdges}
          className="absolute inset-0 overflow-y-auto scrollbar-stable px-6"
          style={{
            paddingTop: chrome.top + 20,
            paddingBottom: chrome.bottom + 24,
            scrollPaddingTop: chrome.top + 8,
            scrollPaddingBottom: chrome.bottom + 8,
          }}
        >
          {children}
        </div>

        {/* Glass header (functional layer) */}
        <div
          ref={headerRef}
          className={`absolute top-0 inset-x-0 z-10 flex items-start justify-between gap-3 pl-6 pr-4 pt-4 pb-3.5 apple-glass-bar transition-shadow duration-200 ${
            scrolledTop ? 'shadow-[0_0.5px_0_var(--separator)]' : ''
          }`}
        >
          <div className="min-w-0 pt-0.5">
            <h3 className="text-[15px] leading-5 font-semibold tracking-[-0.01em] text-ink truncate">{title}</h3>
            {subtitle && <p className="text-[12px] leading-4 text-ink-muted mt-0.5 truncate">{subtitle}</p>}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {headerExtra}
            <button
              type="button"
              onClick={() => onCloseRef.current()}
              aria-label="关闭抽屉"
              title="关闭 (Esc)"
              className="w-7 h-7 inline-flex items-center justify-center rounded-full bg-fill-3 text-ink-muted hover:text-ink hover:bg-fill-2 active:scale-95 transition shrink-0 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35"
            >
              <X className="w-3.5 h-3.5" strokeWidth={2.4} />
            </button>
          </div>
        </div>

        {/* Glass footer (functional layer) */}
        {footer && (
          <div
            ref={footerRef}
            className={`absolute bottom-0 inset-x-0 z-10 px-6 py-3 apple-glass-bar transition-shadow duration-200 ${
              scrolledBottom ? 'shadow-[0_-0.5px_0_var(--separator)]' : ''
            }`}
          >
            {footer}
          </div>
        )}
      </aside>
    </div>
  );
};

import React from 'react';
import { ChevronRight, X } from 'lucide-react';

/* =====================================================================
 * Escape stack — only the topmost overlay closes on Esc
 * (alerts.md › Buttons: "Pressing Escape (Esc) … to cancel")
 * ===================================================================== */

type EscapeOverlayEntry = {
  id: number;
  handler: () => void;
};

const escapeOverlayStack: EscapeOverlayEntry[] = [];
let escapeOverlaySeq = 0;
let escapeOverlayListenerBound = false;

function handleTopEscapeKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || escapeOverlayStack.length === 0) return;
  const top = escapeOverlayStack[escapeOverlayStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top.handler();
}

/**
 * Register an overlay Escape handler on a global LIFO stack so pressing Escape
 * only closes the topmost open Modal / Drawer / CommandPalette.
 */
export function registerTopEscapeHandler(handler: () => void): () => void {
  const id = ++escapeOverlaySeq;
  escapeOverlayStack.push({ id, handler });
  if (!escapeOverlayListenerBound && typeof window !== 'undefined') {
    window.addEventListener('keydown', handleTopEscapeKeyDown, true);
    escapeOverlayListenerBound = true;
  }
  return () => {
    const idx = escapeOverlayStack.findIndex((entry) => entry.id === id);
    if (idx >= 0) escapeOverlayStack.splice(idx, 1);
    if (escapeOverlayStack.length === 0 && escapeOverlayListenerBound && typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleTopEscapeKeyDown, true);
      escapeOverlayListenerBound = false;
    }
  };
}

type IconType = React.FC<{ className?: string }>;

/* =====================================================================
 * AppleSegmented — segmented control with a sliding thumb
 * (segmented-controls.md)
 * ===================================================================== */

export interface AppleSegOption<T extends string> {
  value: T;
  label: string;
  badge?: string | number;
  hint?: string | number;
  disabled?: boolean;
  /** Optional leading SF-Symbol-like icon. */
  icon?: IconType;
  /** Render the counter as an attention badge (red) instead of a quiet count. */
  badgeTone?: 'quiet' | 'alert' | 'accent';
}

export interface AppleSegmentedProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: Array<AppleSegOption<T>>;
  size?: 'sm' | 'md';
  full?: boolean;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function AppleSegmented<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  full = false,
  disabled = false,
  className = '',
  ariaLabel,
}: AppleSegmentedProps<T>) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const btnRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [thumb, setThumb] = React.useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });
  const [animate, setAnimate] = React.useState(false);

  const measureThumb = React.useCallback(() => {
    const container = containerRef.current;
    const activeBtn = btnRefs.current.get(value);
    if (!container || !activeBtn || activeBtn.offsetWidth === 0) {
      setThumb((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    setThumb((prev) =>
      prev.ready && prev.left === activeBtn.offsetLeft && prev.width === activeBtn.offsetWidth
        ? prev
        : { left: activeBtn.offsetLeft, width: activeBtn.offsetWidth, ready: true },
    );
  }, [value]);

  React.useLayoutEffect(() => {
    measureThumb();
  }, [measureThumb, options, size, full]);

  // Enable the slide transition only after the first measurement so the
  // thumb never "flies in" from the left on mount.
  React.useEffect(() => {
    if (!thumb.ready || animate) return;
    const raf = window.requestAnimationFrame(() => setAnimate(true));
    return () => window.cancelAnimationFrame(raf);
  }, [thumb.ready, animate]);

  React.useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !containerRef.current) return;
    const ro = new ResizeObserver(() => measureThumb());
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, [measureThumb]);

  const enabledValues = options.filter((o) => !(disabled || o.disabled)).map((o) => o.value);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    if (enabledValues.length === 0) return;
    e.preventDefault();
    const idx = Math.max(0, enabledValues.indexOf(value));
    const nextIdx =
      e.key === 'ArrowRight' ? (idx + 1) % enabledValues.length : (idx - 1 + enabledValues.length) % enabledValues.length;
    const next = enabledValues[nextIdx];
    if (next !== undefined && next !== value) {
      onChange(next);
      btnRefs.current.get(next)?.focus();
    }
  };

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={`relative inline-flex items-center p-[2px] rounded-[9px] bg-fill-3 shrink-0 select-none ${
        full ? 'w-full' : ''
      } ${className}`.trim()}
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          style={{
            transform: `translateX(${thumb.left - 2}px)`,
            width: `${thumb.width}px`,
          }}
          className={`pointer-events-none absolute top-[2px] bottom-[2px] left-[2px] rounded-[7px] bg-surface dark:bg-[#5a5a5f] shadow-[0_3px_8px_rgba(0,0,0,0.08),0_1px_1px_rgba(0,0,0,0.06),0_0_0_0.5px_rgba(0,0,0,0.04)] dark:shadow-[0_2px_6px_rgba(0,0,0,0.4),inset_0_0.5px_0_rgba(255,255,255,0.14)] ${
            animate ? 'transition-[transform,width] duration-300 ease-[cubic-bezier(0.34,1.2,0.64,1)]' : ''
          }`}
        />
      )}
      {options.map((opt, i) => {
        const active = opt.value === value;
        const isDisabled = disabled || Boolean(opt.disabled);
        const counter = opt.badge !== undefined ? opt.badge : opt.hint;
        const Icon = opt.icon;
        const prev = options[i - 1];
        // Thin separators between two unselected neighbours (classic macOS segmented look)
        const showDivider = i > 0 && !active && prev && prev.value !== value;
        const tone = opt.badgeTone || 'quiet';
        return (
          <React.Fragment key={opt.value}>
            {i > 0 && (
              <span
                aria-hidden="true"
                className={`relative z-0 w-px h-3.5 shrink-0 bg-separator transition-opacity duration-150 ${
                  showDivider ? 'opacity-100' : 'opacity-0'
                }`}
              />
            )}
            <button
              ref={(el) => {
                if (el) btnRefs.current.set(opt.value, el);
                else btnRefs.current.delete(opt.value);
              }}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              disabled={isDisabled}
              onClick={() => {
                if (!isDisabled && opt.value !== value) onChange(opt.value);
              }}
              className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-[7px] whitespace-nowrap tabular-nums shrink-0 transition-[color,transform] duration-150 active:scale-[0.97] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 disabled:opacity-45 disabled:cursor-not-allowed ${
                size === 'sm' ? 'h-[26px] px-2.5 text-[12px]' : 'h-[30px] px-3.5 text-[13px]'
              } ${full ? 'flex-1 min-w-0' : ''} ${
                active
                  ? `${thumb.ready ? '' : 'bg-surface dark:bg-[#5a5a5f] shadow-xs '}text-ink font-semibold`
                  : 'text-ink-secondary hover:text-ink font-medium'
              }`}
            >
              {Icon && <Icon className={`${size === 'sm' ? 'w-3.5 h-3.5' : 'w-[15px] h-[15px]'} shrink-0`} />}
              <span className={full ? 'truncate' : ''}>{opt.label}</span>
              {counter !== undefined && counter !== '' && (
                <span
                  className={`inline-flex items-center justify-center min-w-[18px] h-[16px] px-1 rounded-full text-[10.5px] leading-none font-semibold tabular-nums ${
                    tone === 'alert'
                      ? 'bg-danger-fill text-white'
                      : tone === 'accent'
                        ? 'bg-brand text-white'
                        : active
                          ? 'bg-fill-2 text-ink-secondary'
                          : 'bg-fill-3 text-ink-muted'
                  }`}
                >
                  {counter}
                </span>
              )}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}

/* =====================================================================
 * AppleToggle — switch (toggles.md › Switches)
 * md ≈ macOS regular switch, sm = "mini switch" for grouped-form rows.
 * ===================================================================== */

export interface AppleToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
  className?: string;
  size?: 'sm' | 'md';
}

export const AppleToggle: React.FC<AppleToggleProps> = ({
  checked,
  onChange,
  disabled = false,
  label,
  ariaLabel,
  className = '',
  size = 'md',
}) => {
  const dims =
    size === 'sm'
      ? { w: 32, h: 19, k: 15, stretch: 18 }
      : { w: 42, h: 25, k: 21, stretch: 25 };
  const [pressed, setPressed] = React.useState(false);
  const knobW = pressed && !disabled ? dims.stretch : dims.k;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel || label || '开关'}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      style={{ width: dims.w, height: dims.h }}
      className={`relative inline-flex shrink-0 rounded-full transition-colors duration-200 ease-out focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/40 disabled:opacity-45 disabled:cursor-not-allowed ${
        checked ? 'bg-[var(--apple-green)]' : 'bg-fill-1'
      } ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        style={{
          width: knobW,
          height: dims.k,
          top: (dims.h - dims.k) / 2,
          left: checked ? dims.w - knobW - (dims.h - dims.k) / 2 : (dims.h - dims.k) / 2,
        }}
        className="absolute rounded-full bg-white shadow-[0_2px_5px_rgba(0,0,0,0.18),0_0.5px_1px_rgba(0,0,0,0.14),0_0_0_0.5px_rgba(0,0,0,0.04)] transition-[left,width] duration-250 ease-[cubic-bezier(0.34,1.25,0.64,1)]"
      />
    </button>
  );
};

/* =====================================================================
 * FloatingBatchBar — Liquid Glass floating capsule (functional layer)
 * ===================================================================== */

export interface FloatingBatchBarProps {
  open?: boolean;
  count?: number;
  countLabel?: string;
  summary?: React.ReactNode;
  onClear?: () => void;
  children: React.ReactNode;
  className?: string;
}

export const FloatingBatchBar: React.FC<FloatingBatchBarProps> = ({
  open,
  count,
  countLabel = '项',
  summary,
  onClear,
  children,
  className = '',
}) => {
  const visible = open !== undefined ? open : (count ?? 0) > 0;
  if (!visible) return null;

  return (
    <div
      role="region"
      aria-label="批量操作栏"
      className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 pl-4 pr-1.5 py-1.5 rounded-full apple-glass-floating apple-pop-in max-w-[calc(100vw-2rem)] ${className}`.trim()}
    >
      {summary !== undefined ? (
        <div className="text-[12.5px] font-medium text-ink whitespace-nowrap tabular-nums pr-3 border-r border-separator">
          {summary}
        </div>
      ) : count !== undefined ? (
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-secondary whitespace-nowrap tabular-nums pr-3 border-r border-separator">
          <span className="inline-flex items-center justify-center min-w-[22px] h-[20px] px-1.5 rounded-full bg-brand text-white text-[11.5px] font-semibold">
            {count}
          </span>
          <span>已选 {countLabel}</span>
        </div>
      ) : null}

      <div className="flex items-center gap-1.5 flex-wrap">{children}</div>

      {onClear && (
        <button
          type="button"
          onClick={onClear}
          title="取消选择"
          aria-label="取消选择"
          className="w-8 h-8 inline-flex items-center justify-center rounded-full text-ink-muted hover:text-ink hover:bg-fill-3 active:scale-95 transition shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
};

/* =====================================================================
 * Grouped list primitives (lists-and-tables.md › Style — grouped style;
 * settings.md). Content layer: opaque cell surface + inset hairlines.
 * ===================================================================== */

export interface AppleGroupedSectionProps {
  title?: React.ReactNode;
  /** Trailing accessory on the header line (e.g. a small action). */
  headerAccessory?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** Extra classes for the rounded container. */
  bodyClassName?: string;
  id?: string;
}

export const AppleGroupedSection: React.FC<AppleGroupedSectionProps> = ({
  title,
  headerAccessory,
  footer,
  children,
  className = '',
  bodyClassName = '',
  id,
}) => (
  <section id={id} className={className}>
    {(title || headerAccessory) && (
      <div className="flex items-end justify-between gap-3 apple-section-header">
        {title ? <h4 className="min-w-0 truncate">{title}</h4> : <span />}
        {headerAccessory && <div className="shrink-0 flex items-center gap-1.5 font-normal">{headerAccessory}</div>}
      </div>
    )}
    <div className={`apple-inset-group ${bodyClassName}`.trim()}>{children}</div>
    {footer && <div className="apple-section-footer leading-relaxed">{footer}</div>}
  </section>
);

export interface AppleGroupedRowProps {
  /** Leading icon; rendered inside a colored squircle when `iconColor` is set. */
  icon?: IconType;
  iconColor?: string;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Trailing control (toggle, field, value, button…). */
  children?: React.ReactNode;
  onClick?: () => void;
  /** Show a disclosure chevron (navigation rows). */
  chevron?: boolean;
  /** Stack the control under the label (for wide editors). */
  stacked?: boolean;
  disabled?: boolean;
  className?: string;
}

export const AppleGroupedRow: React.FC<AppleGroupedRowProps> = ({
  icon: Icon,
  iconColor,
  title,
  subtitle,
  children,
  onClick,
  chevron = false,
  stacked = false,
  disabled = false,
  className = '',
}) => {
  const inset = Icon ? (iconColor ? 50 : 42) : 14;
  const content = (
    <>
      <div className={`flex items-center gap-3 min-w-0 ${stacked ? '' : 'flex-1'}`}>
        {Icon &&
          (iconColor ? (
            <AppleIconBadge icon={Icon} color={iconColor} size="sm" />
          ) : (
            <Icon className="w-[18px] h-[18px] text-ink-muted shrink-0" />
          ))}
        <div className="min-w-0">
          <div className="text-[13px] leading-[18px] text-ink">{title}</div>
          {subtitle && <div className="text-[11.5px] leading-[16px] text-ink-muted mt-0.5">{subtitle}</div>}
        </div>
      </div>
      {(children || chevron) && (
        <div
          className={`flex items-center gap-2 text-[13px] text-ink-muted ${
            stacked ? 'w-full' : 'shrink-0 justify-end min-w-0'
          }`}
        >
          {children}
          {chevron && <ChevronRight className="w-3.5 h-3.5 text-ink-muted/70 shrink-0" />}
        </div>
      )}
    </>
  );

  const base = `apple-grouped-row w-full px-3.5 ${
    stacked ? 'py-3 flex flex-col items-stretch gap-2.5' : 'min-h-[44px] py-2 flex items-center justify-between gap-4'
  } text-left ${disabled ? 'opacity-50' : ''} ${className}`.trim();

  if (onClick) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        style={{ ['--row-inset' as string]: `${inset}px` }}
        className={`${base} hover:bg-fill-3/70 active:bg-fill-3 transition-colors focus:outline-none focus-visible:bg-fill-3`}
      >
        {content}
      </button>
    );
  }
  return (
    <div style={{ ['--row-inset' as string]: `${inset}px` }} className={base}>
      {content}
    </div>
  );
};

/* =====================================================================
 * AppleIconBadge — System Settings style squircle icon tile
 * ===================================================================== */

export const APPLE_TINTS = {
  blue: '#0a7cff',
  indigo: '#5856d6',
  purple: '#af52de',
  pink: '#ff2d55',
  red: '#ff3b30',
  orange: '#ff9500',
  yellow: '#ffcc00',
  green: '#34c759',
  teal: '#30b0c7',
  cyan: '#32ade6',
  gray: '#8e8e93',
  graphite: '#636366',
} as const;

export interface AppleIconBadgeProps {
  icon: IconType;
  color: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

export const AppleIconBadge: React.FC<AppleIconBadgeProps> = ({ icon: Icon, color, size = 'sm', className = '' }) => {
  const box =
    size === 'xs'
      ? 'w-5 h-5 rounded-[5px]'
      : size === 'sm'
        ? 'w-[26px] h-[26px] rounded-[7px]'
        : size === 'md'
          ? 'w-8 h-8 rounded-[8px]'
          : 'w-11 h-11 rounded-[11px]';
  const glyph =
    size === 'xs' ? 'w-3 h-3' : size === 'sm' ? 'w-[15px] h-[15px]' : size === 'md' ? 'w-[18px] h-[18px]' : 'w-6 h-6';
  return (
    <span
      aria-hidden="true"
      style={{
        backgroundColor: color,
        backgroundImage: 'linear-gradient(180deg, rgba(255,255,255,0.18), rgba(255,255,255,0) 60%)',
      }}
      className={`${box} inline-grid place-items-center shrink-0 text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_0.5px_1px_rgba(0,0,0,0.12)] ${className}`.trim()}
    >
      <Icon className={glyph} />
    </span>
  );
};

/* =====================================================================
 * AppleToolbarPill — capsule control for the window toolbar
 * (toolbars.md › Actions: monochrome by default, color only for status)
 * ===================================================================== */

export interface AppleToolbarPillProps {
  children?: React.ReactNode;
  onClick?: () => void;
  icon?: IconType;
  tone?: 'neutral' | 'accent' | 'danger' | 'success' | 'warning';
  title?: string;
  ariaLabel?: string;
  className?: string;
  /** Pulsing live dot (Dynamic-Island-like status cue). */
  live?: boolean;
  /** Leading status dot color class (e.g. `bg-[var(--apple-green)]`). */
  dotClassName?: string;
}

export const AppleToolbarPill: React.FC<AppleToolbarPillProps> = ({
  children,
  onClick,
  icon: Icon,
  tone = 'neutral',
  title,
  ariaLabel,
  className = '',
  live = false,
  dotClassName,
}) => {
  const toneCls =
    tone === 'danger'
      ? 'bg-danger-fill text-white hover:brightness-110 shadow-[0_2px_10px_-2px_rgba(215,0,21,0.45)]'
      : tone === 'accent'
        ? 'bg-brand-soft text-brand-fg hover:bg-brand/20'
        : tone === 'success'
          ? 'bg-success-soft text-success'
          : tone === 'warning'
            ? 'bg-warning-soft text-warning'
            : 'text-ink-secondary hover:text-ink hover:bg-fill-3';
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel}
      className={`h-8 px-3 rounded-full inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums text-[12.5px] font-medium leading-none shrink-0 transition-[background-color,color,filter,transform] duration-150 active:scale-[0.96] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${toneCls} ${className}`.trim()}
    >
      {dotClassName && (
        <span
          aria-hidden="true"
          className={`w-[7px] h-[7px] rounded-full shrink-0 ${dotClassName} ${live ? 'apple-live-dot' : ''}`}
        />
      )}
      {!dotClassName && live && (
        <span aria-hidden="true" className="w-[6px] h-[6px] rounded-full bg-white shrink-0 apple-live-dot text-white" />
      )}
      {Icon && <Icon className="w-[15px] h-[15px] shrink-0" />}
      {children}
    </button>
  );
};

/* =====================================================================
 * AppleMeter — hairline resource meter (CPU / memory / disk)
 * ===================================================================== */

export interface AppleMeterProps {
  /** 0–100 */
  value: number | null | undefined;
  warnAt?: number;
  criticalAt?: number;
  className?: string;
  /** Show trailing percentage label. */
  showLabel?: boolean;
  label?: React.ReactNode;
  width?: number | string;
}

export function meterTone(value: number, warnAt = 75, criticalAt = 90): string {
  if (value >= criticalAt) return 'var(--apple-red)';
  if (value >= warnAt) return 'var(--apple-orange)';
  return 'var(--apple-green)';
}

export const AppleMeter: React.FC<AppleMeterProps> = ({
  value,
  warnAt = 75,
  criticalAt = 90,
  className = '',
  showLabel = false,
  label,
  width,
}) => {
  const has = typeof value === 'number' && Number.isFinite(value);
  const v = has ? Math.max(0, Math.min(100, value as number)) : 0;
  return (
    <div className={`flex items-center gap-2 min-w-0 ${className}`.trim()}>
      <div
        className="apple-meter-track flex-1 min-w-[36px]"
        style={width !== undefined ? { width, flex: 'none' } : undefined}
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={has ? Math.round(v) : undefined}
      >
        {has && <span className="apple-meter-fill" style={{ width: `${v}%`, backgroundColor: meterTone(v, warnAt, criticalAt) }} />}
      </div>
      {(showLabel || label !== undefined) && (
        <span className="w-9 text-right text-[11.5px] tabular-nums text-ink-muted shrink-0">
          {label !== undefined ? label : has ? `${Math.round(v)}%` : '—'}
        </span>
      )}
    </div>
  );
};

/* =====================================================================
 * AppleStatusDot — fixed-size semantic dot (never color alone: pair with text)
 * ===================================================================== */

export type AppleStatusTone = 'ok' | 'warn' | 'error' | 'idle' | 'info' | 'busy';

export const AppleStatusDot: React.FC<{ tone: AppleStatusTone; live?: boolean; className?: string; label?: string }> = ({
  tone,
  live = false,
  className = '',
  label,
}) => {
  const color =
    tone === 'ok'
      ? 'bg-[var(--apple-green)] text-[var(--apple-green)]'
      : tone === 'warn'
        ? 'bg-[var(--apple-orange)] text-[var(--apple-orange)]'
        : tone === 'error'
          ? 'bg-[var(--apple-red)] text-[var(--apple-red)]'
          : tone === 'info' || tone === 'busy'
            ? 'bg-[var(--apple-blue)] text-[var(--apple-blue)]'
            : 'bg-[#aeaeb2] dark:bg-[#636366] text-[#aeaeb2]';
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-block w-2 h-2 rounded-full shrink-0 ${color} ${live ? 'apple-live-dot' : ''} ${className}`.trim()}
    />
  );
};

/* =====================================================================
 * AppleEmptyState — gentle, actionable empty view (writing.md)
 * ===================================================================== */

export const AppleEmptyState: React.FC<{
  icon?: IconType;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}> = ({ icon: Icon, title, description, action, compact = false, className = '' }) => (
  <div
    className={`flex flex-col items-center justify-center text-center ${compact ? 'py-8 gap-1.5' : 'py-14 gap-2'} ${className}`.trim()}
  >
    {Icon && (
      <span className="w-11 h-11 rounded-full bg-fill-3 text-ink-muted grid place-items-center mb-1">
        <Icon className="w-5 h-5" />
      </span>
    )}
    <div className="text-[13.5px] font-semibold text-ink">{title}</div>
    {description && <p className="text-[12px] leading-relaxed text-ink-muted max-w-sm">{description}</p>}
    {action && <div className="mt-2 flex items-center gap-2">{action}</div>}
  </div>
);

/* =====================================================================
 * AppleKbd — keycap
 * ===================================================================== */

export const AppleKbd: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
  <kbd className={`apple-kbd ${className}`.trim()}>{children}</kbd>
);

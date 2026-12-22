import React from 'react';

/*
 * Status capsule — soft semantic fill + text-safe semantic label + dot.
 * Status is never conveyed by color alone: dot + text (accessibility.md › Vision).
 * Text colors use the contrast-checked tokens (text-success / text-warning /
 * text-danger / text-brand-fg ≥ 4.5:1 in light and dark).
 */

const TONE = {
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
  accent: 'bg-brand-soft text-brand-fg',
  neutral: 'bg-fill-3 text-ink-secondary',
} as const;

const DOT = {
  green: 'bg-[var(--apple-green)]',
  orange: 'bg-[var(--apple-orange)]',
  red: 'bg-[var(--apple-red)]',
  blue: 'bg-[var(--apple-blue)]',
  gray: 'bg-[#aeaeb2] dark:bg-[#8e8e93]',
} as const;

const STYLE_MAP: Record<string, string> = {
  running: TONE.success,
  completed: TONE.success,
  done: TONE.success,
  paused: TONE.warning,
  queued: TONE.accent,
  timeout: TONE.danger,
  success: TONE.success,
  online: TONE.accent,
  deploying: `${TONE.accent} animate-pulse`,
  partial: TONE.warning,
  stopped: TONE.neutral,
  pending: TONE.neutral,
  unknown: TONE.neutral,
  skipped: TONE.neutral,
  error: TONE.danger,
  failed: TONE.danger,
  critical: 'bg-danger-fill text-white',
  high: TONE.danger,
  medium: TONE.warning,
  low: TONE.accent,
  info: TONE.neutral,
};

const LABEL_MAP: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  done: '已完成',
  paused: '已暂停',
  queued: '排队中',
  timeout: '已超时',
  success: '成功',
  online: '在线就绪',
  deploying: '部署中',
  partial: '部分成功',
  stopped: '已停止',
  pending: '等待中',
  unknown: '未探测',
  skipped: '已跳过',
  error: '异常',
  failed: '失败',
};

const DOT_MAP: Record<string, string> = {
  running: DOT.green,
  completed: DOT.green,
  done: DOT.green,
  success: DOT.green,
  online: DOT.blue,
  deploying: DOT.blue,
  paused: DOT.orange,
  partial: DOT.orange,
  medium: DOT.orange,
  queued: DOT.blue,
  low: DOT.blue,
  timeout: DOT.red,
  error: DOT.red,
  failed: DOT.red,
  critical: 'bg-white',
  high: DOT.red,
  stopped: DOT.gray,
  pending: DOT.gray,
  unknown: DOT.gray,
  skipped: DOT.gray,
  info: DOT.gray,
};

export const StatusBadge: React.FC<{ status: string; label?: string }> = ({ status, label }) => {
  const key = status.toLowerCase();
  const cls = STYLE_MAP[key] || STYLE_MAP.unknown;
  const dot = DOT_MAP[key] || DOT_MAP.unknown;
  const text = label || LABEL_MAP[key] || status;
  return (
    <span
      className={`inline-flex items-center gap-1.5 h-[20px] px-2 text-[11.5px] leading-none font-medium rounded-full whitespace-nowrap tabular-nums ${cls}`}
    >
      <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} />
      {text}
    </span>
  );
};

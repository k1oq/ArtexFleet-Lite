import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Clock,
  Globe,
  HardDrive,
  RefreshCw,
  ScrollText,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { apiFetch } from '../api';
import { KnowledgeBasePage } from '../pages/KnowledgeBasePage';
import { LogsPage } from '../pages/LogsPage';
import {
  APPLE_TINTS,
  AppleGroupedRow,
  AppleGroupedSection,
  AppleIconBadge,
  AppleSegmented,
  AppleStatusDot,
  AppleToggle,
} from './AppleKit';
import { Modal } from './Modal';
import { BTN_DESTRUCTIVE, BTN_PRIMARY, BTN_SECONDARY, BTN_TINTED } from './ui';
import type {
  AutoSyncStatus,
  FleetEnabledModules,
  FleetSettings,
  InterceptAutoPolicy,
  InterceptAutoPolicySummary,
  JobRecord,
  NodePublic,
  PendingScopeAutoPolicySummary,
} from '../types';

export const DEFAULT_ENABLED_MODULES: FleetEnabledModules = {
  command: true,
  deploy: true,
  ops: true,
  sessions: true,
  reports: true,
  cluster: true,
  logs: true,
};

export type SettingsCategory = 'general' | 'patrol' | 'kb' | 'logs';

export interface FleetSettingsModalProps {
  open: boolean;
  onClose: () => void;
  nodes?: NodePublic[];
  settings: FleetSettings;
  settingsLoaded?: boolean;
  autoSync: AutoSyncStatus | null;
  onSaved: (next: FleetSettings) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
  initialCategory?: SettingsCategory;
  theme?: 'dark' | 'light';
  onThemeChange?: (next: 'dark' | 'light') => void;
  jobs?: JobRecord[];
  onRefreshJobs?: () => Promise<void>;
}

/** System Settings–style sidebar: each pane gets a colored squircle icon tile. */
const CATEGORIES: Array<{ id: SettingsCategory; label: string; icon: LucideIcon; tint: string }> = [
  { id: 'general', label: '通用', icon: Settings, tint: APPLE_TINTS.graphite },
  { id: 'patrol', label: '巡检与审批', icon: ShieldCheck, tint: APPLE_TINTS.blue },
  { id: 'kb', label: '知识库', icon: BookOpen, tint: APPLE_TINTS.orange },
  { id: 'logs', label: '操作日志', icon: ScrollText, tint: APPLE_TINTS.teal },
];

/* ---------------------------------------------------------------------
 * Local grouped-form primitives (settings.md › Desktop (macOS);
 * lists-and-tables.md › Style; toggles.md › Switches)
 * ------------------------------------------------------------------- */

/** Small push-button sizing used inside grouped rows. */
const BTN_SM = 'h-7 px-3 text-[12.5px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0';

/** Compact single-line text field for trailing row controls. */
const FIELD_CLS = 'apple-field h-7 px-2.5 text-[13px] text-ink min-w-0';

interface NumFieldProps {
  value: string;
  onChange: (next: string) => void;
  onBlur: () => void;
  ariaLabel: string;
  unit?: string;
  decimal?: boolean;
  disabled?: boolean;
}

/** Right-aligned numeric field + muted unit suffix (fixed widths → aligned column). */
const NumField: React.FC<NumFieldProps> = ({ value, onChange, onBlur, ariaLabel, unit, decimal = false, disabled }) => (
  <span className="inline-flex items-center gap-1.5 shrink-0">
    <input
      type="text"
      inputMode={decimal ? 'decimal' : 'numeric'}
      aria-label={ariaLabel}
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(decimal ? /[^\d.]/g : /[^\d]/g, ''))}
      onBlur={onBlur}
      className="apple-field w-[72px] h-7 px-2 text-right text-[13px] text-ink tabular-nums disabled:opacity-100 disabled:cursor-not-allowed"
    />
    {unit !== undefined && <span className="w-8 text-left text-[12px] text-ink-muted whitespace-nowrap">{unit}</span>}
  </span>
);

interface CheckRowProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  subtitle?: string;
}

/** Leading-checkbox row (toggles.md › Checkboxes: keep checkboxes, title on the trailing side). */
const CheckRow: React.FC<CheckRowProps> = ({ checked, onChange, title, subtitle }) => (
  <label
    style={{ ['--row-inset' as string]: '42px' }}
    className="apple-grouped-row min-h-[44px] px-3.5 py-2 flex items-center gap-3 cursor-pointer select-none hover:bg-fill-3/50 transition-colors"
  >
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      className="w-4 h-4 shrink-0 accent-[var(--apple-blue)] cursor-pointer"
    />
    <span className="min-w-0">
      <span className="block text-[13px] leading-[18px] text-ink">{title}</span>
      {subtitle && <span className="block text-[11.5px] leading-[16px] text-ink-muted mt-0.5">{subtitle}</span>}
    </span>
  </label>
);

interface ConfirmStripProps {
  message: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Inline confirmation for risky policy changes (alerts.md › Buttons: destructive style only to confirm). */
const ConfirmStrip: React.FC<ConfirmStripProps> = ({ message, busy, onCancel, onConfirm }) => (
  <div
    role="alert"
    className="apple-grouped-row px-3.5 py-2.5 bg-warning-soft flex flex-wrap items-center gap-x-3 gap-y-2"
  >
    <AlertTriangle aria-hidden="true" className="w-4 h-4 text-warning shrink-0" />
    <span className="flex-1 min-w-[220px] text-[12.5px] leading-[18px] text-ink">{message}</span>
    <div className="flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        disabled={busy}
        onClick={onCancel}
        className={`${BTN_SM} min-w-[60px] ${BTN_SECONDARY}`}
      >
        取消
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onConfirm}
        className={`${BTN_SM} min-w-[84px] ${BTN_DESTRUCTIVE}`}
      >
        {busy ? '下发中…' : '确认开启'}
      </button>
    </div>
  </div>
);

/** Inline status message row: dot + text, never color alone. */
const NoteRow: React.FC<{ tone: 'ok' | 'error'; children: React.ReactNode }> = ({ tone, children }) => (
  <div className="apple-grouped-row px-3.5 py-2.5 flex items-start gap-2">
    <AppleStatusDot tone={tone} className="mt-[5px]" />
    <span className={`min-w-0 text-[12px] leading-[18px] break-all ${tone === 'ok' ? 'text-success' : 'text-danger'}`}>
      {children}
    </span>
  </div>
);

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  if (raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(raw: string, min: number, max: number, fallback: number): number {
  if (raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export const FleetSettingsModal: React.FC<FleetSettingsModalProps> = ({
  open,
  onClose,
  nodes = [],
  settings,
  settingsLoaded = true,
  autoSync,
  onSaved,
  notify,
  initialCategory = 'general',
  theme,
  onThemeChange,
  jobs = [],
  onRefreshJobs,
}) => {
  const [cat, setCat] = useState<SettingsCategory>(initialCategory);

  // Local theme fallback when controlled theme prop is omitted
  const [localTheme, setLocalTheme] = useState<'dark' | 'light'>(() => {
    if (theme) return theme;
    return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? 'dark'
      : 'light';
  });
  const effectiveTheme = theme ?? localTheme;

  const handleSelectTheme = (next: 'dark' | 'light') => {
    setLocalTheme(next);
    if (onThemeChange) {
      onThemeChange(next);
    } else if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', next === 'dark');
      try {
        localStorage.setItem('artex_fleet_theme', next);
      } catch {
        // ignore storage errors
      }
    }
  };

  // General & Patrol Settings State (string drafts for numeric inputs to fix backspace bug #4)
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(settings.auto_sync_enabled);
  const [intervalSecDraft, setIntervalSecDraft] = useState(String(settings.auto_sync_interval_sec || 30));
  const [syncSnapshots, setSyncSnapshots] = useState(settings.auto_sync_scope?.sync_snapshots !== false);
  const [syncSessions, setSyncSessions] = useState(settings.auto_sync_scope?.sync_sessions !== false);
  const [syncCredentials, setSyncCredentials] = useState(settings.auto_sync_scope?.sync_credentials !== false);
  const [syncNodeIds, setSyncNodeIds] = useState<string[]>(settings.auto_sync_scope?.node_ids || []);
  const [webhookUrl, setWebhookUrl] = useState(settings.notify_webhook_url || '');

  // Task Auto-Complete Guard
  const [guardEnabled, setGuardEnabled] = useState(settings.task_auto_complete_guard?.enabled !== false);
  const [guardMaxHoursDraft, setGuardMaxHoursDraft] = useState(
    String(settings.task_auto_complete_guard?.max_runtime_hours ?? 8),
  );
  const [guardZeroYieldDraft, setGuardZeroYieldDraft] = useState(
    String(settings.task_auto_complete_guard?.zero_yield_hours ?? 0),
  );
  const [guardStallMinDraft, setGuardStallMinDraft] = useState(
    String(settings.task_auto_complete_guard?.stall_minutes ?? 60),
  );
  const [guardSkipChatDraft, setGuardSkipChatDraft] = useState(
    String(settings.task_auto_complete_guard?.skip_active_chat_minutes ?? 15),
  );
  const [guardMinRunHours, setGuardMinRunHours] = useState(
    settings.task_auto_complete_guard?.stall_min_runtime_hours ?? 2,
  );

  // Disk Auto-Cleanup & Pre-Dispatch Cleanup
  const [diskCleanupEnabled, setDiskCleanupEnabled] = useState(
    settings.disk_auto_cleanup?.enabled !== false,
  );
  const [diskRetentionHoursDraft, setDiskRetentionHoursDraft] = useState(
    String(settings.disk_auto_cleanup?.finished_task_retention_hours ?? 8),
  );
  const [diskHighWatermarkDraft, setDiskHighWatermarkDraft] = useState(
    String(settings.disk_auto_cleanup?.high_watermark_pct ?? 75),
  );
  const [diskCheckIntervalDraft, setDiskCheckIntervalDraft] = useState(
    String(settings.disk_auto_cleanup?.check_interval_minutes ?? 60),
  );
  const [diskSessionExpireDraft, setDiskSessionExpireDraft] = useState(
    String(settings.disk_auto_cleanup?.session_expire_days ?? 3),
  );
  const [diskPreDispatchCleanup, setDiskPreDispatchCleanup] = useState(
    settings.disk_auto_cleanup?.pre_dispatch_cleanup !== false,
  );
  const [diskPreDispatchWatermarkDraft, setDiskPreDispatchWatermarkDraft] = useState(
    String(settings.disk_auto_cleanup?.pre_dispatch_watermark_pct ?? 50),
  );
  const [diskPreDispatchMaxFinishedDraft, setDiskPreDispatchMaxFinishedDraft] = useState(
    String(settings.disk_auto_cleanup?.pre_dispatch_max_finished_tasks ?? 2),
  );
  const [diskCriticalGcWatermarkDraft, setDiskCriticalGcWatermarkDraft] = useState(
    String(settings.disk_auto_cleanup?.critical_gc_watermark_pct ?? 85),
  );

  // Intercept & Pending-Scope Policies
  const [autoPolicy, setAutoPolicy] = useState<InterceptAutoPolicy>(
    settings.intercept_auto_policy || 'manual',
  );
  const [autoPolicyStatus, setAutoPolicyStatus] = useState<InterceptAutoPolicySummary | null>(null);
  const [confirmAllowAll, setConfirmAllowAll] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [scopePolicy, setScopePolicy] = useState<InterceptAutoPolicy>(
    settings.pending_scope_auto_policy || 'manual',
  );
  const [scopeAutoNotify, setScopeAutoNotify] = useState<boolean>(
    settings.pending_scope_auto_notify_agent ?? true,
  );
  const [scopePolicyStatus, setScopePolicyStatus] = useState<PendingScopeAutoPolicySummary | null>(null);
  const [confirmScopeAllowAll, setConfirmScopeAllowAll] = useState(false);
  const [savingScopePolicy, setSavingScopePolicy] = useState(false);

  // Credential Index Stats & Rebuild
  const [indexStats, setIndexStats] = useState<{
    total_archived: number;
    high_signal: number;
    broad_signal: number;
    total_indexed: number;
    version: string;
  } | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [lastRebuildNote, setLastRebuildNote] = useState('');

  // Shared Mutual Asset Hub config & live telemetry
  const [hubEnabled, setHubEnabled] = useState(false);
  const [hubUrl, setHubUrl] = useState('');
  const [hubTokenInput, setHubTokenInput] = useState('');
  const [hubTokenMasked, setHubTokenMasked] = useState('');
  const [hubHasToken, setHubHasToken] = useState(false);
  const [hubMatchMode, setHubMatchMode] = useState<'exact' | 'root_domain'>('exact');
  const [hubTtlDaysDraft, setHubTtlDaysDraft] = useState('30');
  const [hubIntervalSecDraft, setHubIntervalSecDraft] = useState('20');
  const [hubConfigSource, setHubConfigSource] = useState<'ui' | 'env' | 'none'>('none');
  const [hubStatus, setHubStatus] = useState<{
    enabled: boolean;
    client_id: string;
    client_label: string;
    last_seq: number;
    server_seq: number;
    outbox_pending: number;
    last_sync_at: string;
    last_error: string;
    total_pulled_targets: number;
    total_pushed_targets: number;
    total_conflicts_blocked: number;
  } | null>(null);
  const [hubBusy, setHubBusy] = useState<'save' | 'test' | 'sync' | null>(null);
  const [hubNote, setHubNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [saving, setSaving] = useState(false);
  const hydratedForOpenRef = useRef(false);

  const noopRefreshJobs = useCallback(async () => {}, []);

  // Decouple category navigation from form hydration so switching #kb / #logs while open works without resetting unsaved drafts
  useEffect(() => {
    if (open) {
      setCat(initialCategory);
    }
  }, [open, initialCategory]);

  // Hydrate form once per open session, waiting until real settings have loaded (settingsLoaded === true)
  useEffect(() => {
    if (!open) {
      hydratedForOpenRef.current = false;
      setConfirmRebuild(false);
      setConfirmAllowAll(false);
      setConfirmScopeAllowAll(false);
      return;
    }
    if (!settingsLoaded || hydratedForOpenRef.current) {
      return;
    }

    hydratedForOpenRef.current = true;
    setAutoSyncEnabled(settings.auto_sync_enabled);
    setIntervalSecDraft(String(settings.auto_sync_interval_sec || 30));
    setSyncSnapshots(settings.auto_sync_scope?.sync_snapshots !== false);
    setSyncSessions(settings.auto_sync_scope?.sync_sessions !== false);
    setSyncCredentials(settings.auto_sync_scope?.sync_credentials !== false);
    setSyncNodeIds(settings.auto_sync_scope?.node_ids || []);
    setWebhookUrl(settings.notify_webhook_url || '');
    setGuardEnabled(settings.task_auto_complete_guard?.enabled !== false);
    setGuardMaxHoursDraft(String(settings.task_auto_complete_guard?.max_runtime_hours ?? 8));
    setGuardZeroYieldDraft(String(settings.task_auto_complete_guard?.zero_yield_hours ?? 0));
    setGuardStallMinDraft(String(settings.task_auto_complete_guard?.stall_minutes ?? 60));
    setGuardSkipChatDraft(String(settings.task_auto_complete_guard?.skip_active_chat_minutes ?? 15));
    setGuardMinRunHours(settings.task_auto_complete_guard?.stall_min_runtime_hours ?? 2);
    setDiskCleanupEnabled(settings.disk_auto_cleanup?.enabled !== false);
    setDiskRetentionHoursDraft(String(settings.disk_auto_cleanup?.finished_task_retention_hours ?? 8));
    setDiskHighWatermarkDraft(String(settings.disk_auto_cleanup?.high_watermark_pct ?? 75));
    setDiskCheckIntervalDraft(String(settings.disk_auto_cleanup?.check_interval_minutes ?? 60));
    setDiskSessionExpireDraft(String(settings.disk_auto_cleanup?.session_expire_days ?? 3));
    setDiskPreDispatchCleanup(settings.disk_auto_cleanup?.pre_dispatch_cleanup !== false);
    setDiskPreDispatchWatermarkDraft(String(settings.disk_auto_cleanup?.pre_dispatch_watermark_pct ?? 50));
    setDiskPreDispatchMaxFinishedDraft(String(settings.disk_auto_cleanup?.pre_dispatch_max_finished_tasks ?? 2));
    setDiskCriticalGcWatermarkDraft(String(settings.disk_auto_cleanup?.critical_gc_watermark_pct ?? 85));
    setAutoPolicy(settings.intercept_auto_policy || 'manual');
    setScopePolicy(settings.pending_scope_auto_policy || 'manual');
    setScopeAutoNotify(settings.pending_scope_auto_notify_agent ?? true);
    setConfirmRebuild(false);
    setConfirmAllowAll(false);
    setConfirmScopeAllowAll(false);

    void apiFetch<{
      ok: boolean;
      total_archived: number;
      high_signal: number;
      broad_signal: number;
      total_indexed: number;
      version: string;
    }>('/api/sessions/credentials/index-stats')
      .then((res) => {
        if (res?.ok) {
          setIndexStats({
            total_archived: res.total_archived,
            high_signal: res.high_signal,
            broad_signal: res.broad_signal,
            total_indexed: res.total_indexed,
            version: res.version,
          });
        }
      })
      .catch(() => undefined);

    void Promise.allSettled([
      apiFetch<{
        auto_policy?: InterceptAutoPolicy;
        auto_policy_status?: InterceptAutoPolicySummary | null;
      }>('/api/intercepts/pending'),
      apiFetch<{
        pending_scope_policy?: InterceptAutoPolicy;
        pending_scope_policy_status?: PendingScopeAutoPolicySummary | null;
      }>('/api/intercepts/pending-scopes'),
    ]).then(([pRes, sRes]) => {
      if (pRes.status === 'fulfilled') {
        if (pRes.value.auto_policy) setAutoPolicy(pRes.value.auto_policy);
        setAutoPolicyStatus(pRes.value.auto_policy_status ?? null);
      }
      if (sRes.status === 'fulfilled') {
        if (sRes.value.pending_scope_policy) setScopePolicy(sRes.value.pending_scope_policy);
        if (typeof sRes.value.pending_scope_policy_status?.auto_notify_agent === 'boolean') {
          setScopeAutoNotify(sRes.value.pending_scope_policy_status.auto_notify_agent);
        }
        setScopePolicyStatus(sRes.value.pending_scope_policy_status ?? null);
      }
    });

    setHubNote(null);
    setHubTokenInput('');
    void apiFetch<{
      ok: boolean;
      config?: {
        enabled: boolean;
        url: string;
        has_token: boolean;
        token_masked: string;
        match_mode: 'exact' | 'root_domain';
        ttl_days: number;
        sync_interval_sec: number;
        source: 'ui' | 'env' | 'none';
      };
      status?: {
        enabled: boolean;
        client_id: string;
        client_label: string;
        last_seq: number;
        server_seq: number;
        outbox_pending: number;
        last_sync_at: string;
        last_error: string;
        total_pulled_targets: number;
        total_pushed_targets: number;
        total_conflicts_blocked: number;
      };
    }>('/api/asset-hub/config')
      .then((res) => {
        if (res?.config) {
          setHubEnabled(res.config.enabled);
          setHubUrl(res.config.url || '');
          setHubHasToken(res.config.has_token);
          setHubTokenMasked(res.config.token_masked || '');
          setHubMatchMode(res.config.match_mode === 'root_domain' ? 'root_domain' : 'exact');
          setHubTtlDaysDraft(String(res.config.ttl_days ?? 30));
          setHubIntervalSecDraft(String(res.config.sync_interval_sec ?? 20));
          setHubConfigSource(res.config.source || 'none');
        }
        if (res?.status) {
          setHubStatus(res.status);
        }
      })
      .catch(() => undefined);
  }, [open, settingsLoaded, settings]);

  const handleTestAssetHub = async () => {
    setHubBusy('test');
    setHubNote(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        client_id?: string;
        client_label?: string;
        server_seq?: number;
        default_match_mode?: string;
        error?: string;
      }>('/api/asset-hub/test', {
        method: 'POST',
        body: JSON.stringify({
          url: hubUrl.trim(),
          ...(hubTokenInput.trim() ? { token: hubTokenInput.trim() } : {}),
        }),
      });
      if (res.ok) {
        const msg = `连接成功：${res.client_label || res.client_id} · seq=${res.server_seq ?? 0} (${res.default_match_mode || 'exact'})`;
        setHubNote({ kind: 'ok', text: msg });
        notify('success', msg);
      } else {
        const msg = res.error || '连接失败';
        setHubNote({ kind: 'err', text: msg });
        notify('error', msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubNote({ kind: 'err', text: msg });
      notify('error', msg);
    } finally {
      setHubBusy(null);
    }
  };

  const handleSaveAssetHub = async () => {
    setHubBusy('save');
    setHubNote(null);
    try {
      const cleanTtl = clampInt(hubTtlDaysDraft, 0, 3650, 30);
      const cleanInterval = clampInt(hubIntervalSecDraft, 5, 3600, 20);
      setHubTtlDaysDraft(String(cleanTtl));
      setHubIntervalSecDraft(String(cleanInterval));
      const res = await apiFetch<{
        ok: boolean;
        config?: {
          enabled: boolean;
          url: string;
          has_token: boolean;
          token_masked: string;
          match_mode: 'exact' | 'root_domain';
          ttl_days: number;
          sync_interval_sec: number;
          source: 'ui' | 'env' | 'none';
        };
        status?: {
          enabled: boolean;
          client_id: string;
          client_label: string;
          last_seq: number;
          server_seq: number;
          outbox_pending: number;
          last_sync_at: string;
          last_error: string;
          total_pulled_targets: number;
          total_pushed_targets: number;
          total_conflicts_blocked: number;
        };
      }>('/api/asset-hub/config', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: hubEnabled,
          url: hubUrl.trim(),
          ...(hubTokenInput.trim() ? { token: hubTokenInput.trim() } : {}),
          match_mode: hubMatchMode,
          ttl_days: cleanTtl,
          sync_interval_sec: cleanInterval,
        }),
      });
      if (res?.config) {
        setHubEnabled(res.config.enabled);
        setHubUrl(res.config.url || '');
        setHubHasToken(res.config.has_token);
        setHubTokenMasked(res.config.token_masked || '');
        setHubMatchMode(res.config.match_mode === 'root_domain' ? 'root_domain' : 'exact');
        setHubTtlDaysDraft(String(res.config.ttl_days ?? 30));
        setHubIntervalSecDraft(String(res.config.sync_interval_sec ?? 20));
        setHubConfigSource(res.config.source || 'ui');
      }
      if (res?.status) setHubStatus(res.status);
      setHubTokenInput('');
      setHubNote({ kind: 'ok', text: '团队资产池配置已保存' });
      notify('success', '团队资产池配置已保存');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubNote({ kind: 'err', text: msg });
      notify('error', msg);
    } finally {
      setHubBusy(null);
    }
  };

  const handleTriggerAssetHubSync = async () => {
    setHubBusy('sync');
    setHubNote(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        pulled?: number;
        pushed?: number;
        conflicts_blocked?: number;
        status?: typeof hubStatus;
      }>('/api/asset-hub/sync', { method: 'POST' });
      if (res?.status) setHubStatus(res.status);
      const msg = `同步完成：拉取 ${res.pulled ?? 0} · 推送 ${res.pushed ?? 0} · 拦截冲突 ${res.conflicts_blocked ?? 0}`;
      setHubNote({ kind: 'ok', text: msg });
      notify('success', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubNote({ kind: 'err', text: msg });
      notify('error', msg);
    } finally {
      setHubBusy(null);
    }
  };

  const handleApplyAutoPolicy = async (nextPolicy: InterceptAutoPolicy) => {
    setSavingPolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        policy: InterceptAutoPolicy;
        settings: FleetSettings;
        auto_policy_status?: InterceptAutoPolicySummary | null;
        drained_count?: number;
      }>('/api/intercepts/auto-policy', {
        method: 'PUT',
        body: JSON.stringify({ policy: nextPolicy }),
      });
      setConfirmAllowAll(false);
      setAutoPolicy(res.policy);
      if (res.auto_policy_status !== undefined) setAutoPolicyStatus(res.auto_policy_status);
      if (res.settings) onSaved(res.settings);
      const label =
        nextPolicy === 'allow_all' ? '自动批准' : nextPolicy === 'deny_all' ? '自动拒绝' : '人工审批';
      notify(
        'success',
        `工具拦截策略已切为「${label}」${res.drained_count ? `（已处理 ${res.drained_count} 条）` : ''}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleApplyScopePolicy = async (nextPolicy: InterceptAutoPolicy) => {
    setSavingScopePolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        policy: InterceptAutoPolicy;
        settings: FleetSettings;
        pending_scope_policy_status?: PendingScopeAutoPolicySummary | null;
        drained_count?: number;
      }>('/api/intercepts/pending-scope-policy', {
        method: 'PUT',
        body: JSON.stringify({ policy: nextPolicy }),
      });
      setConfirmScopeAllowAll(false);
      setScopePolicy(res.policy);
      if (res.pending_scope_policy_status !== undefined) {
        setScopePolicyStatus(res.pending_scope_policy_status);
      }
      if (res.settings) onSaved(res.settings);
      const label =
        nextPolicy === 'allow_all' ? '自动批准' : nextPolicy === 'deny_all' ? '自动拒绝' : '人工授权';
      notify(
        'success',
        `扩域默认策略已切为「${label}」${res.drained_count ? `（已处理 ${res.drained_count} 条）` : ''}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScopePolicy(false);
    }
  };

  const handleToggleScopeAutoNotify = async (nextEnabled: boolean) => {
    setSavingScopePolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        auto_notify_agent: boolean;
        settings: FleetSettings;
        pending_scope_policy_status?: PendingScopeAutoPolicySummary | null;
      }>('/api/intercepts/pending-scope-policy', {
        method: 'PUT',
        body: JSON.stringify({ auto_notify_agent: nextEnabled }),
      });
      setScopeAutoNotify(res.auto_notify_agent);
      if (res.pending_scope_policy_status !== undefined) {
        setScopePolicyStatus(res.pending_scope_policy_status);
      }
      if (res.settings) onSaved(res.settings);
      notify('success', nextEnabled ? '已开启扩域批准后自动唤醒主 Agent' : '已关闭扩域自动唤醒');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScopePolicy(false);
    }
  };

  const handleRebuildIndex = async () => {
    setRebuildingIndex(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        scanned: number;
        matched: number;
        elapsed_ms: number;
        total_credentials: number;
        index_stats: {
          total_archived: number;
          high_signal: number;
          broad_signal: number;
          total_indexed: number;
          version: string;
        };
      }>('/api/sessions/credentials/rebuild-index', { method: 'POST' });
      if (res.index_stats) setIndexStats(res.index_stats);
      setConfirmRebuild(false);
      const sec = (res.elapsed_ms / 1000).toFixed(1);
      const summary = `重建完成：索引 ${res.matched.toLocaleString()} 条，凭据 ${res.total_credentials} 条（${sec}s）`;
      setLastRebuildNote(summary);
      notify('success', summary);
    } catch (err) {
      setConfirmRebuild(false);
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRebuildingIndex(false);
    }
  };

  const toggleSyncNode = (nodeId: string) => {
    setSyncNodeIds((prev) =>
      prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId],
    );
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const cleanInterval = clampInt(intervalSecDraft, 10, 3600, 30);
      const cleanMaxHours = clampFloat(guardMaxHoursDraft, 0, 72, 8);
      const cleanZeroYield = clampFloat(guardZeroYieldDraft, 0, 24, 0);
      const cleanStallMin = clampInt(guardStallMinDraft, 0, 720, 60);
      const cleanSkipChat = clampInt(guardSkipChatDraft, 0, 120, 15);
      const cleanDiskRet = clampInt(diskRetentionHoursDraft, 1, 720, 8);
      const rawDiskWm = clampInt(diskHighWatermarkDraft, 0, 95, 75);
      const cleanDiskWm = rawDiskWm <= 0 ? 0 : Math.max(50, rawDiskWm);
      const cleanDiskInterval = clampInt(diskCheckIntervalDraft, 15, 1440, 60);
      const cleanDiskSessionDays = clampInt(diskSessionExpireDraft, 1, 90, 3);
      const rawPreWm = clampInt(diskPreDispatchWatermarkDraft, 0, 95, 50);
      const cleanPreWm = rawPreWm <= 0 ? 0 : Math.max(30, rawPreWm);
      const cleanPreMax = clampInt(diskPreDispatchMaxFinishedDraft, 0, 100, 2);
      const rawCritWm = clampInt(diskCriticalGcWatermarkDraft, 0, 98, 85);
      const cleanCritWm = rawCritWm <= 0 ? 0 : Math.max(60, rawCritWm);

      setIntervalSecDraft(String(cleanInterval));
      setGuardMaxHoursDraft(String(cleanMaxHours));
      setGuardZeroYieldDraft(String(cleanZeroYield));
      setGuardStallMinDraft(String(cleanStallMin));
      setGuardSkipChatDraft(String(cleanSkipChat));
      setDiskRetentionHoursDraft(String(cleanDiskRet));
      setDiskHighWatermarkDraft(String(cleanDiskWm));
      setDiskCheckIntervalDraft(String(cleanDiskInterval));
      setDiskSessionExpireDraft(String(cleanDiskSessionDays));
      setDiskPreDispatchWatermarkDraft(String(cleanPreWm));
      setDiskPreDispatchMaxFinishedDraft(String(cleanPreMax));
      setDiskCriticalGcWatermarkDraft(String(cleanCritWm));

      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({
          ui_mode: settings.ui_mode || 'simple',
          enabled_modules: settings.enabled_modules || DEFAULT_ENABLED_MODULES,
          auto_sync_enabled: autoSyncEnabled,
          auto_sync_interval_sec: cleanInterval,
          auto_sync_scope: {
            node_ids: syncNodeIds,
            sync_snapshots: syncSnapshots,
            sync_sessions: syncSessions,
            sync_credentials: syncCredentials,
          },
          notify_webhook_url: webhookUrl.trim(),
          task_auto_complete_guard: {
            enabled: guardEnabled,
            max_runtime_hours: cleanMaxHours,
            stall_minutes: cleanStallMin,
            stall_min_runtime_hours: Math.max(0, Math.min(24, Number(guardMinRunHours) || 0)),
            skip_active_chat_minutes: cleanSkipChat,
            zero_yield_hours: cleanZeroYield,
          },
          disk_auto_cleanup: {
            enabled: diskCleanupEnabled,
            finished_task_retention_hours: cleanDiskRet,
            check_interval_minutes: cleanDiskInterval,
            high_watermark_pct: cleanDiskWm,
            critical_gc_watermark_pct: cleanCritWm,
            pre_dispatch_cleanup: diskPreDispatchCleanup,
            pre_dispatch_watermark_pct: cleanPreWm,
            pre_dispatch_max_finished_tasks: cleanPreMax,
            prune_expired_sessions: settings.disk_auto_cleanup?.prune_expired_sessions !== false,
            session_expire_days: cleanDiskSessionDays,
            prune_docker_cache: settings.disk_auto_cleanup?.prune_docker_cache !== false,
          },
        }),
      });
      notify('success', '设置已保存');
      onSaved(res.settings);
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const currentCat = CATEGORIES.find((c) => c.id === cat) || CATEGORIES[0];
  const showFooterBar = cat === 'general' || cat === 'patrol';

  // Sidebar keyboard navigation (↑ / ↓ moves between panes like macOS System Settings)
  const navRefs = useRef<Map<SettingsCategory, HTMLButtonElement>>(new Map());
  const handleNavKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const idx = Math.max(0, CATEGORIES.findIndex((c) => c.id === cat));
    const nextIdx =
      e.key === 'ArrowDown' ? (idx + 1) % CATEGORIES.length : (idx - 1 + CATEGORIES.length) % CATEGORIES.length;
    const next = CATEGORIES[nextIdx];
    if (next) {
      setCat(next.id);
      navRefs.current.get(next.id)?.focus();
    }
  };

  const hubSourceLabel =
    hubConfigSource === 'ui' ? '界面配置' : hubConfigSource === 'env' ? '环境变量' : '未配置';
  const hubStatTiles: Array<[string, number]> = hubStatus
    ? [
        ['已推送', hubStatus.total_pushed_targets],
        ['已拉取', hubStatus.total_pulled_targets],
        ['拦截冲突', hubStatus.total_conflicts_blocked],
        ['离线积压', hubStatus.outbox_pending],
      ]
    : [];

  const preDispatchDisabled = !diskCleanupEnabled || !diskPreDispatchCleanup;

  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-4xl" title={`系统设置 · ${currentCat.label}`} bare>
      <div className="grid grid-cols-[208px_minmax(0,1fr)] h-[640px] max-h-[86vh] min-h-0">
        {/* ───────── Sidebar (window chrome) ───────── */}
        <nav
          aria-label="系统设置分类"
          className="flex flex-col min-h-0 bg-[var(--glass-sidebar-bg)] border-r-[0.5px] border-separator"
        >
          {/* Window controls — close is live; minimize / zoom dimmed (settings.md › Desktop (macOS)) */}
          <div className="h-[52px] px-4 flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭设置"
              title="关闭"
              className="group relative w-3 h-3 rounded-full bg-[#ff5f57] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.12)] grid place-items-center shrink-0 after:absolute after:-inset-1.5 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/40"
            >
              <X
                aria-hidden="true"
                strokeWidth={3}
                className="w-2 h-2 text-black/60 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
              />
            </button>
            <span aria-hidden="true" className="w-3 h-3 rounded-full bg-fill-2 shrink-0" />
            <span aria-hidden="true" className="w-3 h-3 rounded-full bg-fill-2 shrink-0" />
          </div>

          <div
            role="tablist"
            aria-orientation="vertical"
            aria-label="设置面板"
            onKeyDown={handleNavKeyDown}
            className="flex-1 min-h-0 overflow-y-auto px-2.5 pb-3 flex flex-col gap-0.5"
          >
            {CATEGORIES.map((c) => {
              const active = cat === c.id;
              return (
                <button
                  key={c.id}
                  ref={(el) => {
                    if (el) navRefs.current.set(c.id, el);
                    else navRefs.current.delete(c.id);
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => setCat(c.id)}
                  className={`flex items-center gap-2 h-8 px-2 rounded-[7px] text-[13px] text-left whitespace-nowrap transition-colors duration-150 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${
                    active ? 'bg-brand text-white font-medium' : 'text-ink hover:bg-fill-3'
                  }`}
                >
                  <AppleIconBadge icon={c.icon} color={c.tint} size="xs" />
                  <span className="truncate">{c.label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        {/* ───────── Content pane (opaque content layer) ───────── */}
        <div className="flex flex-col min-h-0 min-w-0 bg-canvas">
          {/* Window title reflects the visible pane (settings.md › Desktop (macOS)) */}
          <header className="h-[52px] px-6 flex items-center shrink-0 apple-hairline-b">
            <h3 className="text-[15px] font-semibold text-ink tracking-[-0.01em] truncate">{currentCat.label}</h3>
          </header>

          <div
            key={cat}
            role="tabpanel"
            aria-label={currentCat.label}
            className={`sc-enter flex-1 min-h-0 overflow-y-auto overflow-x-hidden scrollbar-stable px-6 py-5 ${
              showFooterBar ? '' : 'text-xs'
            }`}
          >
            {/* ═════════ Pane 1: 通用 ═════════ */}
            {cat === 'general' && (
              <div className="mx-auto max-w-[680px] space-y-6 text-[13px]">
                {/* Appearance */}
                <AppleGroupedSection title="外观">
                  <AppleGroupedRow title="主题模式" subtitle="切换控制台浅色或深色外观">
                    <AppleSegmented<'light' | 'dark'>
                      size="sm"
                      value={effectiveTheme}
                      onChange={handleSelectTheme}
                      ariaLabel="外观主题"
                      options={[
                        { value: 'light', label: '浅色' },
                        { value: 'dark', label: '深色' },
                      ]}
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Alert Webhook */}
                <AppleGroupedSection
                  title="通知"
                  footer="配置后将在异常、新拦截或重要事件发生时自动推送通知。"
                >
                  <AppleGroupedRow title="告警 Webhook" subtitle="可选">
                    <input
                      aria-label="告警 Webhook"
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      placeholder="https://oapi.dingtalk.com/robot/send?..."
                      className={`${FIELD_CLS} w-[300px] font-mono text-[12px]`}
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Archived Credential Index Maintenance */}
                <AppleGroupedSection
                  title="归档凭据索引"
                  headerAccessory={
                    indexStats ? (
                      <span className="text-[11.5px] tabular-nums whitespace-nowrap">
                        已索引 {indexStats.total_indexed.toLocaleString()} /{' '}
                        {indexStats.total_archived.toLocaleString()} 条 · v{indexStats.version}
                      </span>
                    ) : undefined
                  }
                  footer={
                    lastRebuildNote ? (
                      <span className="inline-flex items-center gap-1.5 text-success">
                        <AppleStatusDot tone="ok" />
                        <span>{lastRebuildNote}</span>
                      </span>
                    ) : undefined
                  }
                >
                  <AppleGroupedRow title="重建凭据索引" subtitle="重扫全部历史归档重建检索索引，约耗时 5～15 秒。">
                    {!confirmRebuild ? (
                      <button
                        type="button"
                        disabled={rebuildingIndex}
                        onClick={() => setConfirmRebuild(true)}
                        className={`${BTN_SM} min-w-[92px] ${BTN_SECONDARY}`}
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>重建索引</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={rebuildingIndex}
                          onClick={() => setConfirmRebuild(false)}
                          className={`${BTN_SM} min-w-[60px] ${BTN_SECONDARY}`}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={rebuildingIndex}
                          onClick={() => void handleRebuildIndex()}
                          className={`${BTN_SM} min-w-[92px] ${BTN_TINTED}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${rebuildingIndex ? 'animate-spin' : ''}`} />
                          <span>{rebuildingIndex ? '重建中…' : '确认重建'}</span>
                        </button>
                      </div>
                    )}
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Shared Mutual Asset Hub */}
                <AppleGroupedSection
                  id="settings-asset-hub"
                  title="团队互助去重中心"
                  headerAccessory={
                    <span className="text-[11.5px] tabular-nums whitespace-nowrap">
                      {hubSourceLabel}
                      {hubStatus?.client_label ? ` · ${hubStatus.client_label}` : ''}
                    </span>
                  }
                  footer="资产池配置独立于底部「保存设置」，需点击「保存资产池配置」后生效。"
                >
                  <AppleGroupedRow
                    icon={Globe}
                    iconColor={APPLE_TINTS.cyan}
                    title="启用跨实例资产去重同步"
                    subtitle="与团队成员共享已派发目标记录，自动拦截重复扫描"
                  >
                    <AppleToggle
                      size="sm"
                      checked={hubEnabled}
                      onChange={setHubEnabled}
                      ariaLabel="启用跨实例资产去重同步"
                    />
                  </AppleGroupedRow>

                  <AppleGroupedRow title="中心地址">
                    <input
                      aria-label="中心地址"
                      value={hubUrl}
                      onChange={(e) => setHubUrl(e.target.value)}
                      placeholder="http://hub.example.com:9100"
                      className={`${FIELD_CLS} w-[280px] font-mono text-[12px]`}
                    />
                  </AppleGroupedRow>

                  <AppleGroupedRow
                    title="实例 Token"
                    subtitle={hubHasToken ? `已保存 ${hubTokenMasked}` : undefined}
                  >
                    <input
                      type="password"
                      aria-label="实例 Token"
                      value={hubTokenInput}
                      onChange={(e) => setHubTokenInput(e.target.value)}
                      placeholder={hubHasToken ? '留空保持当前 Token' : '填入中心签发的 ah_... Token'}
                      className={`${FIELD_CLS} w-[280px] font-mono text-[12px]`}
                    />
                  </AppleGroupedRow>

                  <AppleGroupedRow title="去重粒度">
                    <AppleSegmented<'exact' | 'root_domain'>
                      size="sm"
                      value={hubMatchMode}
                      onChange={setHubMatchMode}
                      ariaLabel="团队去重粒度"
                      options={[
                        { value: 'exact', label: '精确 URL' },
                        { value: 'root_domain', label: '根域名' },
                      ]}
                    />
                  </AppleGroupedRow>

                  <AppleGroupedRow title="过期重扫" subtitle="填 0 表示永久有效">
                    <NumField
                      ariaLabel="过期重扫（天）"
                      unit="天"
                      value={hubTtlDaysDraft}
                      onChange={setHubTtlDaysDraft}
                      onBlur={() => setHubTtlDaysDraft(String(clampInt(hubTtlDaysDraft, 0, 3650, 30)))}
                    />
                  </AppleGroupedRow>

                  <AppleGroupedRow title="同步间隔">
                    <NumField
                      ariaLabel="同步间隔（秒）"
                      unit="秒"
                      value={hubIntervalSecDraft}
                      onChange={setHubIntervalSecDraft}
                      onBlur={() => setHubIntervalSecDraft(String(clampInt(hubIntervalSecDraft, 5, 3600, 20)))}
                    />
                  </AppleGroupedRow>

                  {hubStatus && (
                    <div className="apple-grouped-row px-3.5 py-3">
                      <div className="grid grid-cols-4 gap-3">
                        {hubStatTiles.map(([label, value]) => (
                          <div key={label} className="min-w-0">
                            <div className="text-[11.5px] text-ink-muted whitespace-nowrap">{label}</div>
                            <div className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums tracking-[-0.01em]">
                              {value.toLocaleString()}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {hubStatus?.last_sync_at && (
                    <AppleGroupedRow title="最近同步">
                      <span className="font-mono text-[12px] tabular-nums text-ink-secondary">
                        {hubStatus.last_sync_at.replace('T', ' ').slice(0, 19)}Z
                      </span>
                    </AppleGroupedRow>
                  )}

                  {hubStatus?.last_error && <NoteRow tone="error">最近同步异常：{hubStatus.last_error}</NoteRow>}
                  {hubNote && <NoteRow tone={hubNote.kind === 'ok' ? 'ok' : 'error'}>{hubNote.text}</NoteRow>}

                  <div className="apple-grouped-row px-3.5 py-2.5 flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={hubBusy !== null}
                      onClick={() => void handleTestAssetHub()}
                      className={`${BTN_SM} min-w-[84px] ${BTN_SECONDARY}`}
                    >
                      {hubBusy === 'test' ? '测试中…' : '测试连接'}
                    </button>
                    <button
                      type="button"
                      disabled={hubBusy !== null || !hubEnabled}
                      onClick={() => void handleTriggerAssetHubSync()}
                      className={`${BTN_SM} min-w-[92px] ${BTN_SECONDARY}`}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${hubBusy === 'sync' ? 'animate-spin' : ''}`} />
                      <span>{hubBusy === 'sync' ? '同步中…' : '立即同步'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={hubBusy !== null}
                      onClick={() => void handleSaveAssetHub()}
                      className={`${BTN_SM} min-w-[112px] ${BTN_TINTED}`}
                    >
                      {hubBusy === 'save' ? '保存中…' : '保存资产池配置'}
                    </button>
                  </div>
                </AppleGroupedSection>
              </div>
            )}

            {/* ═════════ Pane 2: 巡检与审批 ═════════ */}
            {cat === 'patrol' && (
              <div className="mx-auto max-w-[680px] space-y-6 text-[13px]">
                {/* Auto Patrol */}
                <AppleGroupedSection
                  title="定时巡检"
                  headerAccessory={
                    autoSync?.last_run_at ? (
                      <span className="text-[11.5px] tabular-nums whitespace-nowrap">
                        上次巡检 {new Date(autoSync.last_run_at).toLocaleTimeString('zh-CN', { hour12: false })}
                      </span>
                    ) : undefined
                  }
                >
                  <AppleGroupedRow
                    icon={RefreshCw}
                    iconColor={APPLE_TINTS.green}
                    title="开启定时巡检"
                    subtitle="定时同步节点会话进度、提取新凭据与检查待审批"
                  >
                    <AppleToggle
                      size="sm"
                      checked={autoSyncEnabled}
                      onChange={setAutoSyncEnabled}
                      ariaLabel="开启定时巡检"
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="巡检间隔" subtitle="范围 10～3600 秒，默认 30 秒">
                    <NumField
                      ariaLabel="巡检间隔（秒）"
                      unit="秒"
                      value={intervalSecDraft}
                      onChange={setIntervalSecDraft}
                      onBlur={() => setIntervalSecDraft(String(clampInt(intervalSecDraft, 10, 3600, 30)))}
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Patrol scope: content */}
                <AppleGroupedSection title="巡检内容" footer="勾选「凭据提取」时会同时开启「会话进度」。">
                  <CheckRow
                    checked={syncSessions}
                    onChange={setSyncSessions}
                    title="会话进度"
                    subtitle="刷新任务状态"
                  />
                  <CheckRow
                    checked={syncCredentials}
                    onChange={(checked) => {
                      setSyncCredentials(checked);
                      if (checked) setSyncSessions(true);
                    }}
                    title="凭据提取"
                    subtitle="提取新凭据并归类"
                  />
                  <CheckRow
                    checked={syncSnapshots}
                    onChange={setSyncSnapshots}
                    title="快照与审批"
                    subtitle="状态快照与推送"
                  />
                </AppleGroupedSection>

                {/* Patrol scope: nodes */}
                {nodes.length > 0 && (
                  <AppleGroupedSection
                    title={
                      <span className="tabular-nums">
                        巡检范围（
                        {syncNodeIds.length === 0
                          ? `全部 ${nodes.length} 台`
                          : `已选 ${syncNodeIds.length}/${nodes.length} 台`}
                        ）
                      </span>
                    }
                    headerAccessory={
                      syncNodeIds.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => setSyncNodeIds([])}
                          className="text-[12px] text-brand-fg hover:underline focus:outline-none focus-visible:underline"
                        >
                          恢复全部
                        </button>
                      ) : undefined
                    }
                    footer="未选择任何节点时巡检全部节点；点击节点可加入或移出巡检范围。"
                  >
                    <div className="px-3.5 py-3 flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                      {nodes.map((n) => {
                        const selected = syncNodeIds.includes(n.id);
                        return (
                          <button
                            key={n.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => toggleSyncNode(n.id)}
                            className={`h-6 px-2 rounded-[6px] text-[12px] font-mono whitespace-nowrap transition-colors duration-150 active:scale-[0.97] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${
                              selected
                                ? 'bg-brand text-white font-medium'
                                : syncNodeIds.length === 0
                                  ? 'bg-fill-3 text-ink-secondary hover:text-ink'
                                  : 'bg-fill-3 text-ink-muted hover:text-ink'
                            }`}
                          >
                            {selected ? '✓ ' : ''}
                            {n.name}
                          </button>
                        );
                      })}
                    </div>
                  </AppleGroupedSection>
                )}

                {/* Approval Policies (apply immediately) */}
                <AppleGroupedSection
                  title="审批策略"
                  footer="审批策略修改后即时下发生效，无需点击「保存设置」。"
                >
                  <AppleGroupedRow
                    title="工具拦截审批"
                    subtitle={
                      autoPolicyStatus?.auto_handled_count
                        ? `本轮已自动处理 ${autoPolicyStatus.auto_handled_count} 条`
                        : '高危工具调用时的默认放行方式'
                    }
                  >
                    <AppleSegmented<InterceptAutoPolicy>
                      size="sm"
                      disabled={savingPolicy}
                      value={autoPolicy}
                      onChange={(next) => {
                        if (next === 'allow_all') {
                          setConfirmAllowAll(true);
                        } else {
                          setConfirmAllowAll(false);
                          void handleApplyAutoPolicy(next);
                        }
                      }}
                      ariaLabel="工具拦截审批策略"
                      options={[
                        { value: 'manual', label: '人工审批' },
                        { value: 'deny_all', label: '自动拒绝' },
                        { value: 'allow_all', label: '自动批准' },
                      ]}
                    />
                  </AppleGroupedRow>
                  {confirmAllowAll && autoPolicy !== 'allow_all' && (
                    <ConfirmStrip
                      message="开启「自动批准」将同步放行当前与后续工具拦截，确认开启？"
                      busy={savingPolicy}
                      onCancel={() => setConfirmAllowAll(false)}
                      onConfirm={() => void handleApplyAutoPolicy('allow_all')}
                    />
                  )}

                  <AppleGroupedRow
                    title="扩域目标授权"
                    subtitle={
                      scopePolicyStatus?.auto_handled_count
                        ? `本轮已自动处理 ${scopePolicyStatus.auto_handled_count} 条`
                        : '任务发现范围外新域名/IP 时的默认策略'
                    }
                  >
                    <AppleSegmented<InterceptAutoPolicy>
                      size="sm"
                      disabled={savingScopePolicy}
                      value={scopePolicy}
                      onChange={(next) => {
                        if (next === 'allow_all') {
                          setConfirmScopeAllowAll(true);
                        } else {
                          setConfirmScopeAllowAll(false);
                          void handleApplyScopePolicy(next);
                        }
                      }}
                      ariaLabel="扩域默认策略"
                      options={[
                        { value: 'manual', label: '人工授权' },
                        { value: 'deny_all', label: '自动拒绝' },
                        { value: 'allow_all', label: '自动批准' },
                      ]}
                    />
                  </AppleGroupedRow>
                  {confirmScopeAllowAll && scopePolicy !== 'allow_all' && (
                    <ConfirmStrip
                      message="开启后新发现的越界域名/IP 将每 10 秒自动加入范围并放行，确认开启？"
                      busy={savingScopePolicy}
                      onCancel={() => setConfirmScopeAllowAll(false)}
                      onConfirm={() => void handleApplyScopePolicy('allow_all')}
                    />
                  )}

                  <AppleGroupedRow
                    title="扩域批准后自动唤醒任务"
                    subtitle="当任务因等待扩域审批暂停时，批准后自动继续执行"
                  >
                    <AppleToggle
                      size="sm"
                      checked={scopeAutoNotify}
                      disabled={savingScopePolicy}
                      onChange={(v) => void handleToggleScopeAutoNotify(v)}
                      ariaLabel="扩域批准后自动唤醒任务"
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Task Auto-Complete Guard */}
                <AppleGroupedSection
                  title="超时自动结单"
                  headerAccessory={
                    autoSync?.task_guard ? (
                      <span className="text-[11.5px] tabular-nums whitespace-nowrap">
                        已自动结单 {autoSync.task_guard.auto_completed_count} 次
                      </span>
                    ) : undefined
                  }
                  footer={`填 0 表示不限制；运行满 ${guardMinRunHours} 小时后进入停滞判定。`}
                >
                  <AppleGroupedRow
                    icon={Clock}
                    iconColor={APPLE_TINTS.orange}
                    title="超时或停滞时自动结单"
                    subtitle="避免长时间空跑占满算力；人工对话期间会自动顺延"
                  >
                    <AppleToggle
                      size="sm"
                      checked={guardEnabled}
                      onChange={setGuardEnabled}
                      ariaLabel="开启超时自动结单"
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="最长运行" disabled={!guardEnabled}>
                    <NumField
                      decimal
                      ariaLabel="最长运行（小时）"
                      unit="小时"
                      disabled={!guardEnabled}
                      value={guardMaxHoursDraft}
                      onChange={setGuardMaxHoursDraft}
                      onBlur={() => setGuardMaxHoursDraft(String(clampFloat(guardMaxHoursDraft, 0, 72, 8)))}
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="无产出早停" disabled={!guardEnabled}>
                    <NumField
                      decimal
                      ariaLabel="无产出早停（小时）"
                      unit="小时"
                      disabled={!guardEnabled}
                      value={guardZeroYieldDraft}
                      onChange={setGuardZeroYieldDraft}
                      onBlur={() => setGuardZeroYieldDraft(String(clampFloat(guardZeroYieldDraft, 0, 24, 0)))}
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="停滞阈值" disabled={!guardEnabled}>
                    <NumField
                      ariaLabel="停滞阈值（分钟）"
                      unit="分钟"
                      disabled={!guardEnabled}
                      value={guardStallMinDraft}
                      onChange={setGuardStallMinDraft}
                      onBlur={() => setGuardStallMinDraft(String(clampInt(guardStallMinDraft, 0, 720, 60)))}
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="对话避让" disabled={!guardEnabled}>
                    <NumField
                      ariaLabel="对话避让（分钟）"
                      unit="分钟"
                      disabled={!guardEnabled}
                      value={guardSkipChatDraft}
                      onChange={setGuardSkipChatDraft}
                      onBlur={() => setGuardSkipChatDraft(String(clampInt(guardSkipChatDraft, 0, 120, 15)))}
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Disk Auto-Cleanup & Anti-Fill Guard */}
                <AppleGroupedSection
                  id="settings-disk-auto-cleanup"
                  title="节点磁盘自动清理与防爆盘"
                  headerAccessory={
                    autoSync?.disk_cleanup?.last_run_at ? (
                      <span className="text-[11.5px] tabular-nums whitespace-nowrap">
                        上次巡检{' '}
                        {new Date(autoSync.disk_cleanup.last_run_at).toLocaleTimeString('zh-CN', { hour12: false })}
                        {autoSync.disk_cleanup.last_removed_task_dirs > 0
                          ? ` · 清 ${autoSync.disk_cleanup.last_removed_task_dirs} 目录`
                          : ''}
                      </span>
                    ) : undefined
                  }
                >
                  <AppleGroupedRow
                    icon={HardDrive}
                    iconColor={APPLE_TINTS.gray}
                    title="定时清理已结单超龄任务目录"
                    subtitle="清理前强制打捞遗漏凭据并备份完整报告，严格跳过运行/排队/暂停任务"
                  >
                    <AppleToggle
                      size="sm"
                      checked={diskCleanupEnabled}
                      onChange={setDiskCleanupEnabled}
                      ariaLabel="开启磁盘自动清理"
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="已结单保留" disabled={!diskCleanupEnabled}>
                    <NumField
                      ariaLabel="已结单保留（小时）"
                      unit="小时"
                      disabled={!diskCleanupEnabled}
                      value={diskRetentionHoursDraft}
                      onChange={setDiskRetentionHoursDraft}
                      onBlur={() =>
                        setDiskRetentionHoursDraft(String(clampInt(diskRetentionHoursDraft, 1, 720, 8)))
                      }
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="高水位应急" disabled={!diskCleanupEnabled}>
                    <NumField
                      ariaLabel="高水位应急（%）"
                      unit="%"
                      disabled={!diskCleanupEnabled}
                      value={diskHighWatermarkDraft}
                      onChange={setDiskHighWatermarkDraft}
                      onBlur={() => {
                        const raw = clampInt(diskHighWatermarkDraft, 0, 95, 75);
                        setDiskHighWatermarkDraft(String(raw <= 0 ? 0 : Math.max(50, raw)));
                      }}
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="巡检间隔" disabled={!diskCleanupEnabled}>
                    <NumField
                      ariaLabel="磁盘巡检间隔（分钟）"
                      unit="分钟"
                      disabled={!diskCleanupEnabled}
                      value={diskCheckIntervalDraft}
                      onChange={setDiskCheckIntervalDraft}
                      onBlur={() =>
                        setDiskCheckIntervalDraft(String(clampInt(diskCheckIntervalDraft, 15, 1440, 60)))
                      }
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="会话缓存过期" disabled={!diskCleanupEnabled}>
                    <NumField
                      ariaLabel="会话缓存过期（天）"
                      unit="天"
                      disabled={!diskCleanupEnabled}
                      value={diskSessionExpireDraft}
                      onChange={setDiskSessionExpireDraft}
                      onBlur={() =>
                        setDiskSessionExpireDraft(String(clampInt(diskSessionExpireDraft, 1, 90, 3)))
                      }
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>

                {/* Pre-dispatch cleanup & in-run GC (subordinate to disk auto-cleanup) */}
                <AppleGroupedSection
                  title="派单前清场与运行中瘦身"
                  footer="触及运行中瘦身 GC 水位时仅安全清理超 30 分钟的闲置 .tmp / 大压缩包，不中断运行中任务。"
                >
                  <AppleGroupedRow
                    title="派单前自动清场"
                    subtitle="接新单前先捞凭据/存报告，再清理多余已结单目录"
                  >
                    <AppleToggle
                      size="sm"
                      checked={diskPreDispatchCleanup}
                      disabled={!diskCleanupEnabled}
                      onChange={setDiskPreDispatchCleanup}
                      ariaLabel="开启派单前自动清场"
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="清场触发水位" subtitle="填 0 表示仅按个数" disabled={preDispatchDisabled}>
                    <NumField
                      ariaLabel="清场触发水位（%）"
                      unit="%"
                      disabled={preDispatchDisabled}
                      value={diskPreDispatchWatermarkDraft}
                      onChange={setDiskPreDispatchWatermarkDraft}
                      onBlur={() => {
                        const raw = clampInt(diskPreDispatchWatermarkDraft, 0, 95, 50);
                        setDiskPreDispatchWatermarkDraft(String(raw <= 0 ? 0 : Math.max(30, raw)));
                      }}
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="最多保留已结单" disabled={preDispatchDisabled}>
                    <NumField
                      ariaLabel="最多保留已结单（个）"
                      unit="个"
                      disabled={preDispatchDisabled}
                      value={diskPreDispatchMaxFinishedDraft}
                      onChange={setDiskPreDispatchMaxFinishedDraft}
                      onBlur={() =>
                        setDiskPreDispatchMaxFinishedDraft(
                          String(clampInt(diskPreDispatchMaxFinishedDraft, 0, 100, 2)),
                        )
                      }
                    />
                  </AppleGroupedRow>
                  <AppleGroupedRow title="运行中瘦身 GC 水位" subtitle="填 0 表示关闭" disabled={!diskCleanupEnabled}>
                    <NumField
                      ariaLabel="运行中瘦身 GC 水位（%）"
                      unit="%"
                      disabled={!diskCleanupEnabled}
                      value={diskCriticalGcWatermarkDraft}
                      onChange={setDiskCriticalGcWatermarkDraft}
                      onBlur={() => {
                        const raw = clampInt(diskCriticalGcWatermarkDraft, 0, 98, 85);
                        setDiskCriticalGcWatermarkDraft(String(raw <= 0 ? 0 : Math.max(60, raw)));
                      }}
                    />
                  </AppleGroupedRow>
                </AppleGroupedSection>
              </div>
            )}

            {/* ═════════ Pane 3: 知识库 ═════════ */}
            {cat === 'kb' && (
              <KnowledgeBasePage
                embedded
                nodes={nodes}
                settings={settings}
                autoSync={autoSync}
                onSettingsUpdated={onSaved}
                notify={notify}
              />
            )}

            {/* ═════════ Pane 4: 操作日志 ═════════ */}
            {cat === 'logs' && (
              <LogsPage
                isActive={open && cat === 'logs'}
                embedded
                nodes={nodes}
                jobs={jobs}
                onRefreshJobs={onRefreshJobs ?? noopRefreshJobs}
                notify={notify}
              />
            )}
          </div>

          {/* Anchored save bar (general & patrol) — the pane's single prominent action */}
          {showFooterBar && (
            <footer className="h-[52px] px-6 apple-hairline-t bg-canvas shrink-0 flex items-center justify-between gap-3">
              <div className="min-w-0 inline-flex items-center gap-1.5 text-[12px] text-ink-muted truncate">
                {!settingsLoaded && (
                  <>
                    <RefreshCw aria-hidden="true" className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>正在同步当前配置…</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={onClose}
                  className={`h-8 min-w-[76px] px-3.5 text-[13px] inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={saving || !settingsLoaded}
                  onClick={() => void handleSave()}
                  className={`h-8 min-w-[96px] px-4 text-[13px] inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                >
                  {saving ? '保存中…' : '保存设置'}
                </button>
              </div>
            </footer>
          )}
        </div>
      </div>
    </Modal>
  );
};

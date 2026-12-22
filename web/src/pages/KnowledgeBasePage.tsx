import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { CopyButton } from '../components/CopyButton';
import { Modal } from '../components/Modal';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import type {
  AutoSyncStatus,
  FleetKBEntry,
  FleetKBStats,
  FleetSettings,
  KBClusterDeleteResult,
  KBReviewStatus,
  KBScopeType,
  KBSyncConfig,
  KBSyncMode,
  KBSyncRunSummary,
  NodePublic,
} from '../types';

export interface KnowledgeBasePageProps {
  nodes: NodePublic[];
  settings: FleetSettings;
  autoSync: AutoSyncStatus | null;
  onSettingsUpdated: (next: FleetSettings) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
  embedded?: boolean;
}

const MODE_OPTIONS: Array<{ value: KBSyncMode; label: string; hint: string }> = [
  {
    value: 'off',
    label: '关闭自动同步',
    hint: '经验仅留各节点本地，按需手动拉取或下发',
  },
  {
    value: 'semi_auto',
    label: '审核后同步',
    hint: '仅收集通用经验，已验证的有效经验自动下发，其余待审核',
  },
  {
    value: 'full_auto',
    label: '全自动同步',
    hint: '自动收集通用经验并同步至所有在线节点',
  },
];

const STATUS_BADGE: Record<KBReviewStatus, { label: string; cls: string }> = {
  approved: {
    label: '已生效',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  pending: {
    label: '待审核',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  },
  rejected: {
    label: '仅本地保存',
    cls: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30',
  },
  deleted: {
    label: '已删除（防重复回流）',
    cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
  },
};

const POLARITY_BADGE: Record<'positive' | 'context' | 'negative', { label: string; cls: string }> = {
  positive: {
    label: '有效经验',
    cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  },
  context: {
    label: '参考资料',
    cls: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
  },
  negative: {
    label: '避坑记录',
    cls: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30',
  },
};

export const KnowledgeBasePage: React.FC<KnowledgeBasePageProps> = ({
  nodes,
  settings,
  autoSync,
  onSettingsUpdated,
  notify,
  embedded = false,
}) => {
  const [items, setItems] = useState<FleetKBEntry[]>([]);
  const [stats, setStats] = useState<FleetKBStats>({
    total: 0,
    approved: 0,
    pending: 0,
    rejected: 0,
    deleted: 0,
    generic: 0,
    incident: 0,
  });
  const [loading, setLoading] = useState(false);

  const [valveMode, setValveMode] = useState<KBSyncMode>(settings.kb_sync?.mode || 'off');
  const [intervalHoursDraft, setIntervalHoursDraft] = useState<string>(
    String(settings.kb_sync?.interval_hours ?? 6),
  );
  const [savingValve, setSavingValve] = useState(false);
  const [syncingAction, setSyncingAction] = useState<'pull' | 'push' | 'sync' | null>(null);
  const [lastSyncInfo, setLastSyncInfo] = useState<KBSyncRunSummary | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<'all_active' | KBReviewStatus>('all_active');
  const [scopeFilter, setScopeFilter] = useState<'all' | KBScopeType>('all');
  const [polarityFilter, setPolarityFilter] = useState<string>('');
  const [queryText, setQueryText] = useState('');
  const [expandedCodes, setExpandedCodes] = useState<Record<string, boolean>>({});
  const [selectedCodes, setSelectedCodes] = useState<Record<string, boolean>>({});
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  // Confirm delete modal
  const [deleteTarget, setDeleteTarget] = useState<FleetKBEntry | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);

  // Edit / Create Modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingCode, setEditingCode] = useState<string | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formComponent, setFormComponent] = useState('');
  const [formCategory, setFormCategory] = useState('methodology');
  const [formPolarity, setFormPolarity] = useState<'positive' | 'context' | 'negative'>('positive');
  const [formKind, setFormKind] = useState('playbook');
  const [formSeverity, setFormSeverity] = useState('');
  const [formCve, setFormCve] = useState('');
  const [formTags, setFormTags] = useState('');
  const [formScope, setFormScope] = useState<KBScopeType>('generic');
  const [formVerified, setFormVerified] = useState(true);
  const [formSummary, setFormSummary] = useState('');
  const [formUsage, setFormUsage] = useState('');
  const [formContent, setFormContent] = useState('');
  const [formPushNow, setFormPushNow] = useState(true);
  const [savingEntry, setSavingEntry] = useState(false);

  useEffect(() => {
    setValveMode(settings.kb_sync?.mode || 'off');
    setIntervalHoursDraft(String(settings.kb_sync?.interval_hours ?? 6));
  }, [settings.kb_sync?.mode, settings.kb_sync?.interval_hours]);

  const fetchKB = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (statusFilter === 'deleted') {
        qs.set('review_status', 'deleted');
        qs.set('include_deleted', '1');
      } else if (statusFilter !== 'all_active') {
        qs.set('review_status', statusFilter);
      }
      if (scopeFilter !== 'all') qs.set('scope_type', scopeFilter);
      if (polarityFilter) qs.set('polarity', polarityFilter);
      if (queryText.trim()) qs.set('q', queryText.trim());

      const res = await apiFetch<{
        items: FleetKBEntry[];
        stats: FleetKBStats;
        config?: KBSyncConfig;
      }>(`/api/kb?${qs.toString()}`);
      setItems(Array.isArray(res.items) ? res.items : []);
      if (res.stats) setStats(res.stats);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, scopeFilter, polarityFilter, queryText, notify]);

  useEffect(() => {
    void fetchKB();
  }, [fetchKB]);

  const selectedCodeList = useMemo(
    () => items.filter((it) => selectedCodes[it.code]).map((it) => it.code),
    [items, selectedCodes],
  );

  const clampHours = (raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || raw.trim() === '') return 6;
    return Math.max(1, Math.min(72, Math.round(parsed)));
  };

  const handleSaveValve = async () => {
    setSavingValve(true);
    try {
      const cleanHours = clampHours(intervalHoursDraft);
      setIntervalHoursDraft(String(cleanHours));
      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({
          kb_sync: {
            mode: valveMode,
            interval_hours: cleanHours,
          },
        }),
      });
      onSettingsUpdated(res.settings);
      const label = MODE_OPTIONS.find((m) => m.value === valveMode)?.label || valveMode;
      notify('success', `知识库同步策略已保存：${label}（每 ${cleanHours} 小时）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingValve(false);
    }
  };

  const handleTriggerSync = async (action: 'pull' | 'push' | 'sync') => {
    setSyncingAction(action);
    try {
      const res = await apiFetch<KBSyncRunSummary>('/api/kb/sync', {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      setLastSyncInfo(res);
      if (res.stats) setStats(res.stats);
      await fetchKB();
      const label = action === 'pull' ? '拉取' : action === 'push' ? '下发' : '双向同步';
      const skippedPart = res.skipped_incidents ? `、保留单次记录 ${res.skipped_incidents} 条在节点` : '';
      notify(
        res.ok ? 'success' : 'error',
        `知识库${label}完成：收集 ${res.pulled_total}（新增 ${res.new_entries}${skippedPart}）、下发 ${res.pushed_total}、清理已删除项 ${res.tombstones_deleted}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingAction(null);
    }
  };

  const handleToggleScope = async (entry: FleetKBEntry) => {
    const nextScope: KBScopeType = entry.scope_type === 'generic' ? 'incident' : 'generic';
    setBusyCode(entry.code);
    try {
      await apiFetch(`/api/kb/${encodeURIComponent(entry.code)}`, {
        method: 'PATCH',
        body: JSON.stringify({ scope_type: nextScope }),
      });
      await fetchKB();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCode(null);
    }
  };

  const handleApprove = async (entry: FleetKBEntry) => {
    setBusyCode(entry.code);
    try {
      const res = await apiFetch<{ ok: boolean; pushed_nodes: string[]; stats: FleetKBStats }>(
        `/api/kb/${encodeURIComponent(entry.code)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({ scope_type: entry.scope_type }),
        },
      );
      if (res.stats) setStats(res.stats);
      await fetchKB();
      notify('success', `已批准并同步到 ${res.pushed_nodes?.length || 0} 台在线节点`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCode(null);
    }
  };

  const handleReject = async (entry: FleetKBEntry) => {
    setBusyCode(entry.code);
    try {
      await apiFetch(`/api/kb/${encodeURIComponent(entry.code)}/reject`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await fetchKB();
      notify('success', `已将「${entry.title}」设为仅本地保存（不下发节点）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCode(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyCode(deleteTarget.code);
    try {
      if (deleteTarget.review_status === 'deleted') {
        await apiFetch(`/api/kb/${encodeURIComponent(deleteTarget.code)}?purge_tombstone=1`, {
          method: 'DELETE',
        });
        notify('success', `已彻底移除删除记录：${deleteTarget.code}`);
      } else {
        const res = await apiFetch<KBClusterDeleteResult & { stats: FleetKBStats }>(
          `/api/kb/${encodeURIComponent(deleteTarget.code)}`,
          { method: 'DELETE' },
        );
        if (res.stats) setStats(res.stats);
        notify(
          res.ok ? 'success' : 'error',
          `已从全集群删除（命中 ${res.deleted_nodes} 台节点，并记录防重复回流）`,
        );
      }
      setDeleteTarget(null);
      await fetchKB();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCode(null);
    }
  };

  const handleBatch = async (
    action: 'approve' | 'reject' | 'delete' | 'set_scope',
    scopeType?: KBScopeType,
  ) => {
    if (!selectedCodeList.length) return;
    setBatchBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; count: number; stats: FleetKBStats }>('/api/kb/batch', {
        method: 'POST',
        body: JSON.stringify({
          action,
          codes: selectedCodeList,
          ...(scopeType ? { scope_type: scopeType } : {}),
        }),
      });
      if (res.stats) setStats(res.stats);
      setSelectedCodes({});
      setBatchDeleteOpen(false);
      await fetchKB();
      notify('success', `批量处理完成：共 ${res.count} 条记录`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const openCreateModal = () => {
    setEditingCode(null);
    setFormTitle('');
    setFormComponent('');
    setFormCategory('methodology');
    setFormPolarity('positive');
    setFormKind('playbook');
    setFormSeverity('');
    setFormCve('');
    setFormTags('');
    setFormScope('generic');
    setFormVerified(true);
    setFormSummary('');
    setFormUsage('');
    setFormContent('');
    setFormPushNow(true);
    setEditorOpen(true);
  };

  const openEditModal = (entry: FleetKBEntry) => {
    setEditingCode(entry.code);
    setFormTitle(entry.title);
    setFormComponent(entry.component);
    setFormCategory(entry.category || 'methodology');
    setFormPolarity(entry.polarity);
    setFormKind(entry.kind || 'playbook');
    setFormSeverity(entry.severity || '');
    setFormCve(entry.cve || '');
    setFormTags((entry.tags || []).join(', '));
    setFormScope(entry.scope_type);
    setFormVerified(entry.verified);
    setFormSummary(entry.summary || '');
    setFormUsage(entry.usage || '');
    setFormContent(entry.content || '');
    setFormPushNow(entry.review_status === 'approved');
    setEditorOpen(true);
  };

  const handleSaveEntry = async () => {
    if (!formTitle.trim()) {
      notify('error', '请填写条目标题');
      return;
    }
    if (!formSummary.trim() && !formUsage.trim() && !formContent.trim()) {
      notify('error', '摘要、命令示例或详细步骤至少填写一项');
      return;
    }
    setSavingEntry(true);
    try {
      if (editingCode) {
        await apiFetch(`/api/kb/${encodeURIComponent(editingCode)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: formTitle.trim(),
            component: formComponent.trim(),
            category: formCategory.trim(),
            polarity: formPolarity,
            kind: formKind.trim(),
            severity: formSeverity.trim(),
            cve: formCve.trim(),
            tags: formTags.split(',').map((t) => t.trim()).filter(Boolean),
            scope_type: formScope,
            verified: formVerified,
            summary: formSummary.trim(),
            usage: formUsage.trim(),
            content: formContent.trim(),
          }),
        });
        notify('success', '知识库条目已更新');
      } else {
        await apiFetch('/api/kb', {
          method: 'POST',
          body: JSON.stringify({
            title: formTitle.trim(),
            component: formComponent.trim(),
            category: formCategory.trim(),
            polarity: formPolarity,
            kind: formKind.trim(),
            severity: formSeverity.trim(),
            cve: formCve.trim(),
            tags: formTags.split(',').map((t) => t.trim()).filter(Boolean),
            scope_type: formScope,
            verified: formVerified,
            summary: formSummary.trim(),
            usage: formUsage.trim(),
            content: formContent.trim(),
            push_now: formPushNow,
          }),
        });
        notify('success', formPushNow ? '已保存并下发至在线节点' : '已保存至待审核列表');
      }
      setEditorOpen(false);
      await fetchKB();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEntry(false);
    }
  };

  const runningNodesCount = nodes.filter((n) => n.status === 'running' || n.artex_initialized).length;
  const syncStatus = autoSync?.kb_sync;
  const allVisibleSelected = items.length > 0 && items.every((it) => selectedCodes[it.code]);

  return (
    <div className="space-y-4 min-w-0">
      {/* Sync Strategy & Quick Actions */}
      <div className="rounded-xl border border-line bg-surface p-3.5 space-y-3">
        {!embedded && (
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-ink flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-brand-fg" />
                知识库
              </h2>
              <p className="text-xs text-ink-muted mt-0.5">
                汇总各节点沉淀的脱敏通用经验与避坑记录，支持审核下发与全集群删除。
              </p>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-ink-secondary whitespace-nowrap">同步策略</span>
            <select
              value={valveMode}
              onChange={(e) => setValveMode(e.target.value as KBSyncMode)}
              className={`${SELECT_CLS} h-8 w-36 text-xs`}
            >
              {MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-1.5 text-ink-muted whitespace-nowrap">
              <span>间隔</span>
              <input
                type="text"
                inputMode="numeric"
                value={intervalHoursDraft}
                onChange={(e) => setIntervalHoursDraft(e.target.value.replace(/[^\d]/g, ''))}
                onBlur={() => setIntervalHoursDraft(String(clampHours(intervalHoursDraft)))}
                className="w-14 h-8 px-2 text-center bg-canvas border border-line rounded-lg text-ink text-xs tabular-nums"
              />
              <span>小时</span>
            </label>
            <button
              type="button"
              disabled={savingValve}
              onClick={() => void handleSaveValve()}
              className={`h-8 min-w-[84px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
            >
              {savingValve ? '保存中…' : '保存策略'}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('pull')}
              className={`h-8 min-w-[76px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
            >
              <Download className={`w-3.5 h-3.5 ${syncingAction === 'pull' ? 'animate-pulse' : ''}`} />
              <span>{syncingAction === 'pull' ? '拉取中…' : '拉取'}</span>
            </button>
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('push')}
              className={`h-8 min-w-[76px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
            >
              <Send className={`w-3.5 h-3.5 ${syncingAction === 'push' ? 'animate-pulse' : ''}`} />
              <span>{syncingAction === 'push' ? '下发中…' : '下发'}</span>
            </button>
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('sync')}
              className={`h-8 min-w-[92px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_ACCENT}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingAction === 'sync' ? 'animate-spin' : ''}`} />
              <span>{syncingAction === 'sync' ? '同步中…' : '双向同步'}</span>
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className={`h-8 min-w-[76px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新增</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted pt-2 border-t border-line/60">
          <span>{MODE_OPTIONS.find((m) => m.value === valveMode)?.hint}</span>
          <span className="font-mono tabular-nums">
            在线节点 {runningNodesCount} 台
            {syncStatus?.last_run_at
              ? ` · 上次同步 ${new Date(syncStatus.last_run_at).toLocaleTimeString('zh-CN', { hour12: false })} (拉${syncStatus.last_pulled}/推${syncStatus.last_pushed})`
              : lastSyncInfo
                ? ` · 上次手动同步 拉${lastSyncInfo.pulled_total}/推${lastSyncInfo.pushed_total}`
                : ''}
            {syncStatus?.last_error ? ` · 错误: ${syncStatus.last_error}` : ''}
          </span>
        </div>
      </div>

      {/* Filters & Batch Bar */}
      <div className="rounded-xl border border-line bg-surface p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                ['all_active', `全部 (${stats.total})`],
                ['pending', `待审核 (${stats.pending})`],
                ['approved', `已生效 (${stats.approved})`],
                ['rejected', `仅本地保存 (${stats.rejected})`],
                ['deleted', `已删除 (${stats.deleted})`],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setStatusFilter(k);
                  setSelectedCodes({});
                }}
                className={`h-7 px-2.5 rounded-lg border whitespace-nowrap tabular-nums transition-colors ${
                  statusFilter === k
                    ? 'bg-primary text-primary-ink border-primary font-medium'
                    : 'bg-subtle text-ink-secondary border-line hover:text-ink'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                ['all', '全部范围'],
                ['generic', '通用经验'],
                ['incident', '单次记录'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setScopeFilter(k)}
                className={`h-7 px-2.5 rounded-lg border whitespace-nowrap transition-colors ${
                  scopeFilter === k
                    ? 'bg-brand-soft text-brand-fg border-brand font-medium'
                    : 'bg-subtle text-ink-secondary border-line hover:text-ink'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="搜索组件、CVE、标题或命令关键词…"
              className={`${INPUT_CLS} h-8 pl-8 text-xs`}
            />
          </div>
          <select
            value={polarityFilter}
            onChange={(e) => setPolarityFilter(e.target.value)}
            className={`${SELECT_CLS} h-8 w-36 text-xs`}
          >
            <option value="">全部类型</option>
            <option value="positive">有效经验</option>
            <option value="context">参考资料</option>
            <option value="negative">避坑记录</option>
          </select>
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchKB()}
            className={`h-8 min-w-[76px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>

        {/* Batch selection row */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/60 text-xs">
          <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer select-none tabular-nums">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              onChange={(e) => {
                if (e.target.checked) {
                  const next: Record<string, boolean> = {};
                  for (const it of items) next[it.code] = true;
                  setSelectedCodes(next);
                } else {
                  setSelectedCodes({});
                }
              }}
            />
            <span>
              全选当前 ({items.length} 条{selectedCodeList.length > 0 ? `，已选 ${selectedCodeList.length}` : ''})
            </span>
          </label>

          {selectedCodeList.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('approve')}
                className={`h-7 min-w-[104px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap tabular-nums shrink-0 ${BTN_PRIMARY}`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>批准下发 ({selectedCodeList.length})</span>
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('set_scope', 'generic')}
                className={`h-7 min-w-[78px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                标为通用
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('set_scope', 'incident')}
                className={`h-7 min-w-[78px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                标为单次
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('reject')}
                className={`h-7 min-w-[84px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                仅本地保存
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchDeleteOpen(true)}
                className="h-7 min-w-[88px] px-2.5 text-xs rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>批量删除</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Entries List */}
      <div className="space-y-2">
        {items.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-8 text-center text-xs text-ink-muted">
            {loading ? '正在加载知识库…' : '当前筛选条件下暂无记录，可点击上方「拉取」或「新增」。'}
          </div>
        ) : (
          items.map((entry) => {
            const expanded = Boolean(expandedCodes[entry.code]);
            const checked = Boolean(selectedCodes[entry.code]);
            const stBadge = STATUS_BADGE[entry.review_status];
            const polBadge = POLARITY_BADGE[entry.polarity] || POLARITY_BADGE.positive;
            const busy = busyCode === entry.code;

            return (
              <div
                key={entry.code}
                className="rounded-xl border border-line bg-surface p-3.5 space-y-2 hover:border-line-strong transition-colors"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelectedCodes((prev) => ({ ...prev, [entry.code]: e.target.checked }))
                      }
                      className="mt-1 shrink-0"
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCodes((prev) => ({ ...prev, [entry.code]: !expanded }))
                          }
                          className="text-left font-semibold text-sm text-ink hover:text-brand-fg inline-flex items-center gap-1 min-w-0"
                        >
                          {expanded ? (
                            <ChevronDown className="w-4 h-4 shrink-0 text-ink-muted" />
                          ) : (
                            <ChevronRight className="w-4 h-4 shrink-0 text-ink-muted" />
                          )}
                          <span className="break-words min-w-0">{entry.title}</span>
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <button
                          type="button"
                          disabled={busy}
                          title={entry.scope_reason || '点击切换通用经验/单次记录'}
                          onClick={() => void handleToggleScope(entry)}
                          className={`px-2 py-0.5 rounded-md border font-medium whitespace-nowrap ${
                            entry.scope_type === 'generic'
                              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                              : 'bg-orange-500/10 text-orange-700 dark:text-orange-300 border-orange-500/30'
                          }`}
                        >
                          {entry.scope_type === 'generic' ? '通用经验' : '单次记录'}
                        </button>
                        <span className={`px-2 py-0.5 rounded-md border whitespace-nowrap ${stBadge.cls}`}>
                          {stBadge.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded-md border whitespace-nowrap ${polBadge.cls}`}>
                          {polBadge.label}
                        </span>
                        {entry.verified && (
                          <span className="px-2 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300 inline-flex items-center gap-1 whitespace-nowrap">
                            <ShieldCheck className="w-3 h-3" />
                            已验证
                          </span>
                        )}
                        {entry.component && (
                          <span className="px-2 py-0.5 rounded-md border border-line bg-subtle font-mono text-ink-secondary max-w-full truncate">
                            {entry.component}
                          </span>
                        )}
                        {entry.cve && (
                          <span className="px-2 py-0.5 rounded-md border border-rose-500/30 bg-rose-500/10 font-mono text-rose-700 dark:text-rose-300">
                            {entry.cve}
                          </span>
                        )}
                        <span className="text-ink-muted font-mono tabular-nums">
                          来源:{entry.origin_node_name || entry.source} · 命中:{entry.hit_count} · 已同步:{entry.synced_nodes.length}台
                        </span>
                      </div>

                      {entry.summary && (
                        <p className="text-xs text-ink-secondary leading-relaxed break-words">{entry.summary}</p>
                      )}
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {entry.review_status !== 'approved' && entry.review_status !== 'deleted' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApprove(entry)}
                        className={`h-7 min-w-[82px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>批准下发</span>
                      </button>
                    )}
                    {entry.review_status === 'pending' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleReject(entry)}
                        className={`h-7 min-w-[82px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>仅本地存</span>
                      </button>
                    )}
                    {entry.review_status !== 'deleted' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openEditModal(entry)}
                        className={`h-7 min-w-[60px] px-2 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>编辑</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDeleteTarget(entry)}
                      className="h-7 min-w-[72px] px-2 text-xs rounded-lg border border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{entry.review_status === 'deleted' ? '彻底移除' : '删除'}</span>
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="pt-2.5 mt-2 border-t border-line/70 space-y-2.5 pl-6 text-xs">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-ink-muted">
                      <span>编号: {entry.code}</span>
                      <CopyButton text={entry.code} label="复制编号" />
                      {entry.synced_nodes.length > 0 && (
                        <span>已同步节点: {entry.synced_nodes.join(', ')}</span>
                      )}
                    </div>
                    {entry.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {entry.tags.map((t) => (
                          <span
                            key={t}
                            className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] font-mono text-ink-secondary"
                          >
                            {t}
                          </span>
                        ))}
                      </div>
                    )}
                    {entry.usage && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px] font-medium text-ink-secondary">
                          <span>验证命令 / 用法示例</span>
                          <CopyButton text={entry.usage} label="复制命令" />
                        </div>
                        <pre className="p-2.5 rounded-lg bg-canvas border border-line font-mono text-[11px] text-ink whitespace-pre-wrap break-all">
                          {entry.usage}
                        </pre>
                      </div>
                    )}
                    {entry.content && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-ink-secondary">详细步骤与说明</div>
                        <pre className="p-2.5 rounded-lg bg-canvas border border-line text-[11px] text-ink-secondary whitespace-pre-wrap leading-relaxed font-sans">
                          {entry.content}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Delete Confirm Modal */}
      <ConfirmModal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        busy={deleteTarget ? busyCode === deleteTarget.code : false}
        title={deleteTarget?.review_status === 'deleted' ? '彻底移除删除记录' : '全集群删除知识库条目'}
        confirmLabel={deleteTarget?.review_status === 'deleted' ? '确认移除' : '确认删除'}
        message={
          deleteTarget?.review_status === 'deleted'
            ? `确认将已删除记录「${deleteTarget.code}」彻底移除？如果节点上仍残留旧文件，后续拉取可能会再次同步回来。`
            : `确认全集群删除「${deleteTarget?.title || ''}」？将同步从在线节点删除，并保留防重复回流标记。`
        }
        danger
      />

      {/* Batch Delete Confirm Modal */}
      <ConfirmModal
        open={batchDeleteOpen}
        onClose={() => setBatchDeleteOpen(false)}
        onConfirm={() => void handleBatch('delete')}
        busy={batchBusy}
        title="批量删除知识库条目"
        confirmLabel={`确认删除 (${selectedCodeList.length} 条)`}
        message={`确认从所有在线节点删除选中的 ${selectedCodeList.length} 条记录，并保留防重复回流标记？`}
        danger
      />

      {/* Create / Edit Entry Modal */}
      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        title={editingCode ? `编辑知识库条目 (${editingCode})` : '新增知识库条目'}
        subtitle="请勿填入真实目标域名或明文凭据，使用 <TARGET> / <API_KEY> 占位"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-ink-secondary mb-1">条目标题 *</label>
              <input
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="例如：Flowise 反代路径大小写绕过"
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">适用组件 / 服务</label>
              <input
                value={formComponent}
                onChange={(e) => setFormComponent(e.target.value)}
                placeholder="如：Flowise / LiteLLM / n8n"
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-5 gap-2.5">
            <div>
              <label className="block font-medium text-ink-secondary mb-1">适用范围</label>
              <select
                value={formScope}
                onChange={(e) => setFormScope(e.target.value as KBScopeType)}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="generic">通用经验</option>
                <option value="incident">单次记录</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">条目类型</label>
              <select
                value={formPolarity}
                onChange={(e) => setFormPolarity(e.target.value as 'positive' | 'context' | 'negative')}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="positive">有效经验</option>
                <option value="context">参考资料</option>
                <option value="negative">避坑记录</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">分类</label>
              <input
                value={formCategory}
                onChange={(e) => setFormCategory(e.target.value)}
                placeholder="auth-bypass / rce"
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">形态</label>
              <select
                value={formKind}
                onChange={(e) => setFormKind(e.target.value)}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="playbook">playbook</option>
                <option value="poc">poc</option>
                <option value="exp">exp</option>
                <option value="script">script</option>
                <option value="payload">payload</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">关联 CVE</label>
              <input
                value={formCve}
                onChange={(e) => setFormCve(e.target.value)}
                placeholder="CVE-2026-..."
                className={`${INPUT_CLS} text-xs font-mono`}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-ink-secondary mb-1">标签（逗号分隔）</label>
              <input
                value={formTags}
                onChange={(e) => setFormTags(e.target.value)}
                placeholder="litellm, auth-bypass, proxy"
                className={`${INPUT_CLS} text-xs font-mono`}
              />
            </div>
            <div className="flex items-end gap-4 pb-1.5">
              <label className="inline-flex items-center gap-2 text-ink cursor-pointer">
                <input
                  type="checkbox"
                  checked={formVerified}
                  onChange={(e) => setFormVerified(e.target.checked)}
                />
                <span>已实测可复用</span>
              </label>
              {!editingCode && (
                <label className="inline-flex items-center gap-2 text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formPushNow}
                    onChange={(e) => setFormPushNow(e.target.checked)}
                  />
                  <span>保存并下发全集群</span>
                </label>
              )}
            </div>
          </div>

          <div>
            <label className="block font-medium text-ink-secondary mb-1">核心结论摘要 *</label>
            <textarea
              rows={2}
              value={formSummary}
              onChange={(e) => setFormSummary(e.target.value)}
              placeholder="简明概括触发条件、思路或避坑点"
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          <div>
            <label className="block font-medium text-ink-secondary mb-1">验证命令示例</label>
            <textarea
              rows={2}
              value={formUsage}
              onChange={(e) => setFormUsage(e.target.value)}
              placeholder="curl -sk https://<TARGET>/..."
              className={`${TEXTAREA_CLS} text-xs font-mono`}
            />
          </div>

          <div>
            <label className="block font-medium text-ink-secondary mb-1">详细步骤与说明</label>
            <textarea
              rows={5}
              value={formContent}
              onChange={(e) => setFormContent(e.target.value)}
              placeholder="完整排查步骤与判断细节…"
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-line">
            <button
              type="button"
              onClick={() => setEditorOpen(false)}
              className={`h-8 min-w-[72px] px-4 text-xs inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={savingEntry}
              onClick={() => void handleSaveEntry()}
              className={`h-8 min-w-[92px] px-4 text-xs inline-flex items-center justify-center whitespace-nowrap ${BTN_PRIMARY}`}
            >
              {savingEntry ? '保存中…' : editingCode ? '保存修改' : '保存条目'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

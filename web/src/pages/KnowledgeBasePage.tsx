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

interface KnowledgeBasePageProps {
  nodes: NodePublic[];
  settings: FleetSettings;
  autoSync: AutoSyncStatus | null;
  onSettingsUpdated: (next: FleetSettings) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

const MODE_OPTIONS: Array<{ value: KBSyncMode; label: string; hint: string }> = [
  { value: 'off', label: '关闭自动同步（默认）', hint: '实战经验仅保存在子机本地，可按需手动拉取通用型并筛选同步（事件型始终留子机本地）' },
  { value: 'semi_auto', label: '半自动阀门（策略 A）', hint: '仅上传通用型进主控（事件型留子机本地）；verified=true 的通用正向打法自动广播，其余通用型待审核' },
  { value: 'full_auto', label: '全自动同步', hint: '仅上传通用型进主控并自动全集群广播，事件型直接留子机本地不上传' },
];

const STATUS_BADGE: Record<KBReviewStatus, { label: string; cls: string }> = {
  approved: {
    label: '已批准生效',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  pending: {
    label: '待审核',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  },
  rejected: {
    label: '仅主控归档',
    cls: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30',
  },
  deleted: {
    label: '全集群已删（墓碑）',
    cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
  },
};

const POLARITY_BADGE: Record<'positive' | 'context' | 'negative', { label: string; cls: string }> = {
  positive: {
    label: '正向打法',
    cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  },
  context: {
    label: '资料参考',
    cls: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
  },
  negative: {
    label: '负面避坑',
    cls: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30',
  },
};

export const KnowledgeBasePage: React.FC<KnowledgeBasePageProps> = ({
  nodes,
  settings,
  autoSync,
  onSettingsUpdated,
  notify,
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
  const [intervalHours, setIntervalHours] = useState<number>(settings.kb_sync?.interval_hours ?? 6);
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
    setIntervalHours(settings.kb_sync?.interval_hours ?? 6);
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

  const handleSaveValve = async () => {
    setSavingValve(true);
    try {
      const cleanHours = Math.max(1, Math.min(72, Math.round(Number(intervalHours) || 6)));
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
      notify('success', `KB 同步阀门已保存：${label}（周期 ${cleanHours}h）`);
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
      const skippedPart = res.skipped_incidents ? `、跳过事件型 ${res.skipped_incidents} 留本地` : '';
      notify(
        res.ok ? 'success' : 'error',
        `KB ${label}完成：上传通用型 ${res.pulled_total}（新增 ${res.new_entries}${skippedPart}）、下发 ${res.pushed_total}、清理墓碑 ${res.tombstones_deleted}`,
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
      notify('success', `已批准并同步到 ${res.pushed_nodes?.length || 0} 台在线 ArtexStar 子机`);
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
      notify('success', `已将「${entry.title}」设为仅主控归档（不下发子机）`);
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
        notify('success', `已从主控彻底清理墓碑记录：${deleteTarget.code}`);
      } else {
        const res = await apiFetch<KBClusterDeleteResult & { stats: FleetKBStats }>(
          `/api/kb/${encodeURIComponent(deleteTarget.code)}`,
          { method: 'DELETE' },
        );
        if (res.stats) setStats(res.stats);
        notify(
          res.ok ? 'success' : 'error',
          `全集群删除完成：命中删除 ${res.deleted_nodes} 台子机（已写入墓碑防止回流）`,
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
      notify('success', `批量操作完成：共处理 ${res.count} 条 KB 记录`);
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
      notify('error', '摘要、命令模板或详细步骤至少填写一项');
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
        notify('success', '已更新主控知识库条目（如需下发请点击批准/下发）');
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
        notify('success', formPushNow ? '已保存并广播到全集群在线 ArtexStar 子机' : '已保存到主控待审核队列');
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
    <div className="space-y-4">
      {/* Top Valve & Actions Card */}
      <div className="rounded-xl border border-line bg-surface p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-brand-fg" />
              实战知识库中心（主控真理源 + 子机安全同步）
            </h2>
            <p className="text-xs text-ink-muted mt-1">
              集中沉淀子机实战提炼的脱敏通用打法与避坑判据，区分「通用型」与「事件型」防止脏经验扩散，支持全集群一键删除（带墓碑防回流）。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('pull')}
              className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Download className={`w-3.5 h-3.5 ${syncingAction === 'pull' ? 'animate-pulse' : ''}`} />
              {syncingAction === 'pull' ? '拉取中...' : '拉取子机沉淀'}
            </button>
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('push')}
              className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Send className={`w-3.5 h-3.5 ${syncingAction === 'push' ? 'animate-pulse' : ''}`} />
              {syncingAction === 'push' ? '下发中...' : '下发已批准项'}
            </button>
            <button
              type="button"
              disabled={syncingAction !== null}
              onClick={() => void handleTriggerSync('sync')}
              className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_ACCENT}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingAction === 'sync' ? 'animate-spin' : ''}`} />
              {syncingAction === 'sync' ? '同步中...' : '双向同步一次'}
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5" />
              手工新增
            </button>
          </div>
        </div>

        {/* 3-Mode Valve Config */}
        <div className="rounded-lg border border-line bg-subtle/40 p-3 space-y-3">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-2">
            {MODE_OPTIONS.map((opt) => {
              const active = valveMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setValveMode(opt.value)}
                  className={`text-left rounded-lg border p-2.5 transition-colors ${
                    active
                      ? 'bg-brand-soft/60 border-brand text-ink'
                      : 'bg-surface border-line text-ink-secondary hover:text-ink hover:border-line-strong'
                  }`}
                >
                  <div className="text-xs font-semibold flex items-center justify-between gap-2">
                    <span>{opt.label}</span>
                    {active && <span className="text-[10px] font-mono text-brand-fg">当前选中</span>}
                  </div>
                  <p className="text-[11px] text-ink-muted mt-1 leading-snug">{opt.hint}</p>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-line/60">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="flex items-center gap-2 text-ink-secondary">
                <span>定时同步间隔（小时，仅非关闭时启用）</span>
                <input
                  type="number"
                  min={1}
                  max={72}
                  value={intervalHours}
                  onChange={(e) => setIntervalHours(Number(e.target.value) || 6)}
                  className="w-20 h-8 px-2 bg-canvas border border-line rounded-lg text-ink text-xs"
                />
              </label>
              <button
                type="button"
                disabled={savingValve}
                onClick={() => void handleSaveValve()}
                className={`px-3 py-1.5 text-xs ${BTN_PRIMARY}`}
              >
                {savingValve ? '保存中...' : '保存同步阀门'}
              </button>
            </div>
            <div className="text-[11px] font-mono text-ink-muted">
              在线候选节点 {runningNodesCount} 台
              {syncStatus?.last_run_at
                ? ` · 上次调度 ${new Date(syncStatus.last_run_at).toLocaleString()} (拉${syncStatus.last_pulled}/推${syncStatus.last_pushed})`
                : lastSyncInfo
                  ? ` · 上次手动同步 传${lastSyncInfo.pulled_total}/推${lastSyncInfo.pushed_total}${lastSyncInfo.skipped_incidents ? `/留本地事件${lastSyncInfo.skipped_incidents}` : ''}`
                  : ' · 暂无自动调度运行记录'}
              {syncStatus?.last_error ? ` · 错误: ${syncStatus.last_error}` : ''}
            </div>
          </div>
        </div>

        {/* Stats Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-xs">
          <div className="rounded-lg border border-line bg-subtle/30 px-3 py-2">
            <div className="text-ink-muted text-[11px]">主控有效总数</div>
            <div className="font-semibold font-mono text-sm text-ink mt-0.5">{stats.total}</div>
          </div>
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-3 py-2">
            <div className="text-emerald-700 dark:text-emerald-300 text-[11px]">已批准生效</div>
            <div className="font-semibold font-mono text-sm text-emerald-700 dark:text-emerald-300 mt-0.5">{stats.approved}</div>
          </div>
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2">
            <div className="text-amber-700 dark:text-amber-300 text-[11px]">待审核拦截</div>
            <div className="font-semibold font-mono text-sm text-amber-700 dark:text-amber-300 mt-0.5">{stats.pending}</div>
          </div>
          <div className="rounded-lg border border-line bg-subtle/30 px-3 py-2">
            <div className="text-ink-muted text-[11px]">仅主控归档</div>
            <div className="font-semibold font-mono text-sm text-ink mt-0.5">{stats.rejected}</div>
          </div>
          <div className="rounded-lg border border-sky-500/25 bg-sky-500/5 px-3 py-2">
            <div className="text-sky-700 dark:text-sky-300 text-[11px]">通用型规律</div>
            <div className="font-semibold font-mono text-sm text-sky-700 dark:text-sky-300 mt-0.5">{stats.generic}</div>
          </div>
          <div className="rounded-lg border border-orange-500/25 bg-orange-500/5 px-3 py-2">
            <div className="text-orange-700 dark:text-orange-300 text-[11px]">事件型个案</div>
            <div className="font-semibold font-mono text-sm text-orange-700 dark:text-orange-300 mt-0.5">{stats.incident}</div>
          </div>
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/5 px-3 py-2">
            <div className="text-rose-700 dark:text-rose-300 text-[11px]">全集群已删墓碑</div>
            <div className="font-semibold font-mono text-sm text-rose-700 dark:text-rose-300 mt-0.5">{stats.deleted}</div>
          </div>
        </div>
      </div>

      {/* Filters & Batch Bar */}
      <div className="rounded-xl border border-line bg-surface p-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                ['all_active', `有效全部 (${stats.total})`],
                ['pending', `待审核 (${stats.pending})`],
                ['approved', `已批准 (${stats.approved})`],
                ['rejected', `仅主控归档 (${stats.rejected})`],
                ['deleted', `已删墓碑 (${stats.deleted})`],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setStatusFilter(k);
                  setSelectedCodes({});
                }}
                className={`px-2.5 py-1 rounded-lg border transition-colors ${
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
                ['all', '全部类型'],
                ['generic', '仅通用型'],
                ['incident', '仅事件型'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setScopeFilter(k)}
                className={`px-2.5 py-1 rounded-lg border transition-colors ${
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

        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <div className="md:col-span-2 relative">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="搜索组件、CVE、标题、摘要或命令关键词..."
              className={`${INPUT_CLS} pl-8 text-xs`}
            />
          </div>
          <select
            value={polarityFilter}
            onChange={(e) => setPolarityFilter(e.target.value)}
            className={`${SELECT_CLS} text-xs`}
          >
            <option value="">全部极性（正向 / 参考 / 负面避坑）</option>
            <option value="positive">正向打法 (positive)</option>
            <option value="context">资料参考 (context)</option>
            <option value="negative">负面避坑 (negative)</option>
          </select>
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchKB()}
            className={`h-9 px-3 text-xs inline-flex items-center justify-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新列表
          </button>
        </div>

        {/* Batch selection row */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/60 text-xs">
          <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer select-none">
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
              全选当前展示 ({items.length} 条{selectedCodeList.length > 0 ? `，已选 ${selectedCodeList.length} 条` : ''})
            </span>
          </label>

          {selectedCodeList.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('approve')}
                className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                批量批准并下发 ({selectedCodeList.length})
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('set_scope', 'generic')}
                className={`px-2.5 py-1 text-xs ${BTN_SECONDARY}`}
              >
                标为通用型
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('set_scope', 'incident')}
                className={`px-2.5 py-1 text-xs ${BTN_SECONDARY}`}
              >
                标为事件型
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatch('reject')}
                className={`px-2.5 py-1 text-xs ${BTN_SECONDARY}`}
              >
                仅主控归档
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchDeleteOpen(true)}
                className="px-2.5 py-1 text-xs rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 inline-flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                批量全集群删除
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Entries List */}
      <div className="space-y-2">
        {items.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-8 text-center text-sm text-ink-muted">
            {loading ? '正在加载主控知识库...' : '当前筛选条件下暂无条目，可点击右上角「拉取子机沉淀」或「手工新增」。'}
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
                          className="text-left font-semibold text-sm text-ink hover:text-brand-fg inline-flex items-center gap-1"
                        >
                          {expanded ? (
                            <ChevronDown className="w-4 h-4 shrink-0 text-ink-muted" />
                          ) : (
                            <ChevronRight className="w-4 h-4 shrink-0 text-ink-muted" />
                          )}
                          <span>{entry.title}</span>
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <button
                          type="button"
                          disabled={busy}
                          title={entry.scope_reason || '点击切换通用型/事件型'}
                          onClick={() => void handleToggleScope(entry)}
                          className={`px-2 py-0.5 rounded-md border font-medium ${
                            entry.scope_type === 'generic'
                              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                              : 'bg-orange-500/10 text-orange-700 dark:text-orange-300 border-orange-500/30'
                          }`}
                        >
                          {entry.scope_type === 'generic' ? '通用型' : '事件型'}
                        </button>
                        <span className={`px-2 py-0.5 rounded-md border ${stBadge.cls}`}>
                          {stBadge.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded-md border ${polBadge.cls}`}>
                          {polBadge.label}
                        </span>
                        {entry.verified && (
                          <span className="px-2 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300 inline-flex items-center gap-1">
                            <ShieldCheck className="w-3 h-3" />
                            已验证
                          </span>
                        )}
                        {entry.component && (
                          <span className="px-2 py-0.5 rounded-md border border-line bg-subtle font-mono text-ink-secondary">
                            {entry.component}
                          </span>
                        )}
                        {entry.cve && (
                          <span className="px-2 py-0.5 rounded-md border border-rose-500/30 bg-rose-500/10 font-mono text-rose-700 dark:text-rose-300">
                            {entry.cve}
                          </span>
                        )}
                        <span className="text-ink-muted font-mono">
                          来源:{entry.origin_node_name || entry.source} · 命中:{entry.hit_count} · 同步:{entry.synced_nodes.length}台
                        </span>
                      </div>

                      {entry.scope_reason && (
                        <div className="text-[11px] text-ink-muted">
                          归类依据：{entry.scope_reason}
                        </div>
                      )}
                      {entry.summary && (
                        <p className="text-xs text-ink-secondary leading-relaxed">{entry.summary}</p>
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
                        className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        批准下发
                      </button>
                    )}
                    {entry.review_status === 'pending' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleReject(entry)}
                        className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        仅留主控
                      </button>
                    )}
                    {entry.review_status !== 'deleted' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openEditModal(entry)}
                        className={`px-2 py-1 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        编辑
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDeleteTarget(entry)}
                      className="px-2 py-1 text-xs rounded-lg border border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 inline-flex items-center gap-1"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {entry.review_status === 'deleted' ? '清墓碑' : '全集群删'}
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="pt-2.5 mt-2 border-t border-line/70 space-y-2.5 pl-6 text-xs">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-ink-muted">
                      <span>code: {entry.code}</span>
                      <CopyButton text={entry.code} label="复制 code" />
                      {entry.synced_nodes.length > 0 && (
                        <span>已分布节点: {entry.synced_nodes.join(', ')}</span>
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
                          <span>脱敏验证命令 / 用法示例</span>
                          <CopyButton text={entry.usage} label="复制命令" />
                        </div>
                        <pre className="p-2.5 rounded-lg bg-canvas border border-line font-mono text-[11px] text-ink whitespace-pre-wrap break-all">
                          {entry.usage}
                        </pre>
                      </div>
                    )}
                    {entry.content && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-ink-secondary">完整排查与判据正文</div>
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
        title={deleteTarget?.review_status === 'deleted' ? '彻底清理墓碑记录' : '全集群删除 KB 条目'}
        confirmLabel={deleteTarget?.review_status === 'deleted' ? '确认清墓碑' : '确认全集群删除'}
        message={
          deleteTarget?.review_status === 'deleted'
            ? `确认将墓碑「${deleteTarget.code}」从主控数据库中彻底删除吗？注意：若某台子机仍残留该条记录，清墓碑后后续拉取可能再次引入。`
            : `确认全集群删除「${deleteTarget?.title || ''}」吗？主控会写入 deleted 墓碑防止子机重新回流，并立即向全部在线 ArtexStar 子机下发 DELETE 指令。`
        }
      />

      {/* Batch Delete Confirm Modal */}
      <ConfirmModal
        open={batchDeleteOpen}
        onClose={() => setBatchDeleteOpen(false)}
        onConfirm={() => void handleBatch('delete')}
        busy={batchBusy}
        title="批量全集群删除 KB 条目"
        confirmLabel={`确认删除 (${selectedCodeList.length} 条)`}
        message={`确认将选中的 ${selectedCodeList.length} 条 KB 条目在主控标记为删除墓碑，并同步从所有在线 ArtexStar 子机删除吗？`}
      />

      {/* Create / Edit Entry Modal */}
      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        title={editingCode ? `编辑 KB 条目 (${editingCode})` : '手工新增实战知识库条目'}
        subtitle="严禁包含真实目标域名、IP 凭据或 API Key 原文，请使用 <TARGET> / <API_KEY> 脱敏占位"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-ink-secondary mb-1">条目标题 *</label>
              <input
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="例如：Flowise 反代 /API 大写绕过 ACL"
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">适用组件 / 栈</label>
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
              <label className="block font-medium text-ink-secondary mb-1">通用/事件类型</label>
              <select
                value={formScope}
                onChange={(e) => setFormScope(e.target.value as KBScopeType)}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="generic">通用型 (generic)</option>
                <option value="incident">事件型 (incident)</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-ink-secondary mb-1">极性</label>
              <select
                value={formPolarity}
                onChange={(e) => setFormPolarity(e.target.value as 'positive' | 'context' | 'negative')}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="positive">正向打法</option>
                <option value="context">资料参考</option>
                <option value="negative">负面避坑</option>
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
              <label className="block font-medium text-ink-secondary mb-1">Kind</label>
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
              <label className="block font-medium text-ink-secondary mb-1">Tags（逗号分隔）</label>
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
                <span>已实测可复用 (verified)</span>
              </label>
              {!editingCode && (
                <label className="inline-flex items-center gap-2 text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formPushNow}
                    onChange={(e) => setFormPushNow(e.target.checked)}
                  />
                  <span>立即批准并广播全集群</span>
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
              placeholder="简明概括触发条件、绕过手法或止损判据"
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          <div>
            <label className="block font-medium text-ink-secondary mb-1">脱敏验证命令模板 (usage)</label>
            <textarea
              rows={2}
              value={formUsage}
              onChange={(e) => setFormUsage(e.target.value)}
              placeholder="curl -sk https://<TARGET>/..."
              className={`${TEXTAREA_CLS} text-xs font-mono`}
            />
          </div>

          <div>
            <label className="block font-medium text-ink-secondary mb-1">详细排查与判据正文 (content)</label>
            <textarea
              rows={5}
              value={formContent}
              onChange={(e) => setFormContent(e.target.value)}
              placeholder="完整排查步骤与防误判细节..."
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-line">
            <button type="button" onClick={() => setEditorOpen(false)} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
              取消
            </button>
            <button
              type="button"
              disabled={savingEntry}
              onClick={() => void handleSaveEntry()}
              className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}
            >
              {savingEntry ? '保存中...' : editingCode ? '保存修改' : '保存条目'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

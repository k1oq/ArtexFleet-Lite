import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../api';
import {
  APPLE_TINTS,
  AppleEmptyState,
  AppleGroupedRow,
  AppleGroupedSection,
  AppleMeter,
  AppleStatusDot,
  AppleToggle,
} from './AppleKit';
import { BTN_PRIMARY, BTN_SECONDARY, BTN_TINTED } from './ui';
import { formatBytes } from '../taskTemplates';
import type {
  DiskAutoCleanupConfig,
  DiskAutoCleanupStatus,
  NodeDiskCleanupResult,
  NodeDiskHealthItem,
} from '../types';

interface NodeDiskHealthPanelProps {
  selectedNodeIds?: string[];
  notify: (type: 'success' | 'error', msg: string) => void;
  autoLoad?: boolean;
}

/** Compact control sizing (macOS push button, 13px). */
const CTRL_SM = 'h-8 px-3 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0';
/** Inline numeric field inside a grouped row (9px inner radius). */
const NUM_CLS =
  'apple-field h-7 w-16 px-2 text-center text-[12.5px] font-mono tabular-nums focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30';
/** Quiet column header (lists-and-tables.md › Desktop). */
const TH_BASE = 'h-9 px-3 text-[11.5px] font-medium text-ink-muted whitespace-nowrap apple-hairline-b';
const TH_CLS = `${TH_BASE} text-left`;

export const NodeDiskHealthPanel: React.FC<NodeDiskHealthPanelProps> = ({
  selectedNodeIds,
  notify,
  autoLoad = true,
}) => {
  const [items, setItems] = useState<NodeDiskHealthItem[]>([]);
  const [checkedAt, setCheckedAt] = useState('');
  const [vaultCount, setVaultCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [pruneFinishedTasks, setPruneFinishedTasks] = useState(true);
  const [finishedTaskRetentionHours, setFinishedTaskRetentionHours] = useState(8);
  const [pruneDockerImages, setPruneDockerImages] = useState(true);
  const [pruneUnusedVolumes, setPruneUnusedVolumes] = useState(true);
  const [pruneExpiredSessions, setPruneExpiredSessions] = useState(true);
  const [sessionExpireDays, setSessionExpireDays] = useState(3);
  const [pickedIds, setPickedIds] = useState<Record<string, boolean>>({});
  const [lastResults, setLastResults] = useState<NodeDiskCleanupResult[] | null>(null);

  // Configurable auto-cleanup policy state (synced with /api/settings/fleet)
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [autoRetentionHours, setAutoRetentionHours] = useState(8);
  const [autoCheckIntervalMin, setAutoCheckIntervalMin] = useState(60);
  const [autoHighWatermarkPct, setAutoHighWatermarkPct] = useState(75);
  const [autoPruneSessions, setAutoPruneSessions] = useState(true);
  const [autoSessionDays, setAutoSessionDays] = useState(3);
  const [autoPruneDocker, setAutoPruneDocker] = useState(true);
  const [autoStatus, setAutoStatus] = useState<DiskAutoCleanupStatus | null>(null);
  const [loadedPolicy, setLoadedPolicy] = useState<DiskAutoCleanupConfig | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [runningAutoNow, setRunningAutoNow] = useState(false);

  const loadHealth = useCallback(
    async (days = sessionExpireDays, retHours = finishedTaskRetentionHours, syncPolicy = false) => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({
          session_expire_days: String(days),
          finished_task_retention_hours: String(retHours),
        });
        if (selectedNodeIds && selectedNodeIds.length > 0) {
          qs.set('node_ids', selectedNodeIds.join(','));
        }
        const res = await apiFetch<{
          items: NodeDiskHealthItem[];
          checked_at: string;
          preserved_vault_total?: number;
          disk_auto_cleanup?: DiskAutoCleanupConfig;
          disk_cleanup_status?: DiskAutoCleanupStatus | null;
        }>(`/api/cluster/disk-health?${qs.toString()}`);
        setItems(res.items || []);
        setCheckedAt(res.checked_at || '');
        if (typeof res.preserved_vault_total === 'number') setVaultCount(res.preserved_vault_total);
        if (res.disk_cleanup_status !== undefined) setAutoStatus(res.disk_cleanup_status);
        if (syncPolicy && res.disk_auto_cleanup) {
          const cfg = res.disk_auto_cleanup;
          setLoadedPolicy(cfg);
          setAutoEnabled(cfg.enabled !== false);
          setAutoRetentionHours(cfg.finished_task_retention_hours ?? 8);
          setAutoCheckIntervalMin(cfg.check_interval_minutes ?? 60);
          setAutoHighWatermarkPct(cfg.high_watermark_pct ?? 75);
          setAutoPruneSessions(cfg.prune_expired_sessions !== false);
          setAutoSessionDays(cfg.session_expire_days ?? 3);
          setAutoPruneDocker(cfg.prune_docker_cache !== false);
          setFinishedTaskRetentionHours(cfg.finished_task_retention_hours ?? 8);
          setSessionExpireDays(cfg.session_expire_days ?? 3);
        }
        // Auto-preselect nodes that have reclaimable space or warning/critical disk
        const nextPicked: Record<string, boolean> = {};
        for (const it of res.items || []) {
          if (
            it.ok &&
            (it.alert_level !== 'ok' ||
              (it.tasks_reclaimable_bytes || 0) > 0 ||
              it.docker_images_reclaimable_bytes > 0 ||
              it.docker_unused_volumes.length > 0 ||
              it.sessions_old_bytes > 0)
          ) {
            nextPicked[it.node_id] = true;
          }
        }
        setPickedIds(nextPicked);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [finishedTaskRetentionHours, notify, selectedNodeIds, sessionExpireDays],
  );

  useEffect(() => {
    if (autoLoad) void loadHealth(sessionExpireDays, finishedTaskRetentionHours, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLoad]);

  const handleSaveAutoPolicy = async () => {
    setSavingPolicy(true);
    try {
      const clampedRet = Math.max(1, Math.min(720, Math.round(Number(autoRetentionHours) || 8)));
      const clampedInt = Math.max(15, Math.min(1440, Math.round(Number(autoCheckIntervalMin) || 60)));
      const rawWm = Math.round(Number(autoHighWatermarkPct) || 0);
      const clampedWm = rawWm <= 0 ? 0 : Math.max(50, Math.min(95, rawWm));
      const clampedDays = Math.max(1, Math.min(90, Math.round(Number(autoSessionDays) || 3)));
      const res = await apiFetch<{
        auto_sync?: { disk_cleanup?: DiskAutoCleanupStatus };
      }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({
          disk_auto_cleanup: {
            ...(loadedPolicy || {}),
            enabled: autoEnabled,
            finished_task_retention_hours: clampedRet,
            check_interval_minutes: clampedInt,
            high_watermark_pct: clampedWm,
            prune_expired_sessions: autoPruneSessions,
            session_expire_days: clampedDays,
            prune_docker_cache: autoPruneDocker,
          },
        }),
      });
      setAutoRetentionHours(clampedRet);
      setAutoCheckIntervalMin(clampedInt);
      setAutoHighWatermarkPct(clampedWm);
      setAutoSessionDays(clampedDays);
      setFinishedTaskRetentionHours(clampedRet);
      setSessionExpireDays(clampedDays);
      if (res.auto_sync?.disk_cleanup) setAutoStatus(res.auto_sync.disk_cleanup);
      notify(
        'success',
        autoEnabled
          ? `自动防爆盘策略已生效：已结单超 ${clampedRet}h 自动清临时目录${clampedWm > 0 ? ` · ≥${clampedWm}% 触发应急回收` : ''}`
          : '已关闭自动磁盘清理定时任务',
      );
      await loadHealth(clampedDays, clampedRet, false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleRunAutoCleanupNow = async () => {
    setRunningAutoNow(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        summary: {
          nodes_ok: number;
          nodes_total: number;
          reclaimed_bytes: number;
          finished_tasks_removed: number;
          expired_sessions_removed: number;
          results: NodeDiskCleanupResult[];
        };
        disk_cleanup_status?: DiskAutoCleanupStatus | null;
      }>('/api/cluster/disk-auto-cleanup/run', {
        method: 'POST',
        body: JSON.stringify(selectedNodeIds && selectedNodeIds.length > 0 ? { node_ids: selectedNodeIds } : {}),
      });
      if (res.disk_cleanup_status !== undefined) setAutoStatus(res.disk_cleanup_status);
      setLastResults(res.summary.results || []);
      notify(
        'success',
        `按策略巡检清理完成 (${res.summary.nodes_ok}/${res.summary.nodes_total} 台)：释放 ${formatBytes(res.summary.reclaimed_bytes)} · 清旧任务目录 ${res.summary.finished_tasks_removed} 个 · 清过期会话 ${res.summary.expired_sessions_removed} 个`,
      );
      await loadHealth(sessionExpireDays, finishedTaskRetentionHours, false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningAutoNow(false);
    }
  };

  const activePickedIds = items.filter((it) => it.ok && pickedIds[it.node_id]).map((it) => it.node_id);

  const handleCleanup = async (targetNodeIds: string[]) => {
    if (targetNodeIds.length === 0) {
      notify('error', '请先勾选需要瘦身的节点');
      return;
    }
    if (!pruneFinishedTasks && !pruneDockerImages && !pruneUnusedVolumes && !pruneExpiredSessions) {
      notify('error', '请至少勾选一项清理内容');
      return;
    }
    setCleaning(true);
    try {
      const res = await apiFetch<{
        results: NodeDiskCleanupResult[];
        totals: {
          ok: number;
          failed: number;
          reclaimed_bytes: number;
          expired_sessions_removed: number;
          finished_tasks_removed?: number;
        };
      }>('/api/cluster/disk-cleanup', {
        method: 'POST',
        body: JSON.stringify({
          node_ids: targetNodeIds,
          prune_finished_tasks: pruneFinishedTasks,
          finished_task_retention_hours: finishedTaskRetentionHours,
          high_watermark_pct: autoHighWatermarkPct,
          prune_docker_images: pruneDockerImages,
          prune_unused_volumes: pruneUnusedVolumes,
          prune_expired_sessions: pruneExpiredSessions,
          session_expire_days: sessionExpireDays,
        }),
      });
      setLastResults(res.results || []);
      notify(
        res.totals.failed > 0 && res.totals.ok === 0 ? 'error' : 'success',
        `节点瘦身完成：成功 ${res.totals.ok} 台${
          res.totals.failed > 0 ? `，失败 ${res.totals.failed} 台` : ''
        } · 共释放约 ${formatBytes(res.totals.reclaimed_bytes)}${
          (res.totals.finished_tasks_removed || 0) > 0
            ? ` · 清旧任务目录 ${res.totals.finished_tasks_removed} 个`
            : ''
        }${
          res.totals.expired_sessions_removed > 0
            ? ` · 清理过期会话 ${res.totals.expired_sessions_removed} 个`
            : ''
        }`,
      );
      await loadHealth(sessionExpireDays, finishedTaskRetentionHours, false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  };

  const criticalCount = items.filter((i) => i.ok && i.alert_level === 'critical').length;
  const warnCount = items.filter((i) => i.ok && i.alert_level === 'warn').length;

  // Map the server's alert level onto the hairline meter tone (green / orange / red).
  const meterThresholds = (level: string) =>
    level === 'critical'
      ? { warnAt: 0, criticalAt: 0 }
      : level === 'warn'
        ? { warnAt: 0, criticalAt: 101 }
        : { warnAt: 101, criticalAt: 101 };

  const okItems = items.filter((i) => i.ok);

  return (
    <div className="space-y-5">
      {/* Header — title, status summary (dot + text), refresh */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink inline-flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-ink-secondary" />
              节点磁盘清理
            </h3>
            {criticalCount > 0 && (
              <span className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-full bg-danger-soft text-danger text-[11.5px] font-medium whitespace-nowrap tabular-nums">
                <AppleStatusDot tone="error" />
                {criticalCount} 台高危 (≥85%)
              </span>
            )}
            {warnCount > 0 && (
              <span className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-full bg-warning-soft text-warning text-[11.5px] font-medium whitespace-nowrap tabular-nums">
                <AppleStatusDot tone="warn" />
                {warnCount} 台预警 (≥75%)
              </span>
            )}
          </div>
          <p className="text-[12px] leading-relaxed text-ink-muted max-w-3xl">
            自动清理已结单超龄任务的临时工作目录（<code className="font-mono text-ink-secondary">/opt/artex/data/tasks/&lt;id&gt;</code>，保留任务记录、报告与凭据），严格跳过运行 / 排队 / 暂停中的任务。
            {vaultCount !== null && (
              <span className="ml-1.5 inline-flex items-center gap-1 text-success whitespace-nowrap">
                <ShieldCheck className="w-3.5 h-3.5" />
                永久库已保护 {vaultCount} 条凭据
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          {checkedAt && (
            <span className="text-[11.5px] text-ink-muted tabular-nums whitespace-nowrap">
              检测于 {new Date(checkedAt).toLocaleTimeString()}
            </span>
          )}
          <button
            type="button"
            disabled={loading || cleaning || runningAutoNow}
            onClick={() => void loadHealth(sessionExpireDays, finishedTaskRetentionHours, false)}
            className={`min-w-[96px] ${CTRL_SM} ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            重新体检
          </button>
        </div>
      </div>

      {/* Auto-cleanup policy — grouped settings (settings.md / toggles.md › Switches) */}
      <AppleGroupedSection
        title="定时自动防爆盘策略"
        headerAccessory={
          autoStatus?.last_run_at ? (
            <span className="text-[11.5px] text-ink-muted tabular-nums whitespace-nowrap">
              上次自动清理 {new Date(autoStatus.last_run_at).toLocaleTimeString()} · 释放{' '}
              {formatBytes(autoStatus.last_reclaimed_bytes)}
              {autoStatus.last_removed_task_dirs > 0 ? ` (${autoStatus.last_removed_task_dirs} 目录)` : ''}
            </span>
          ) : undefined
        }
      >
        <AppleGroupedRow
          icon={Clock}
          iconColor={APPLE_TINTS.blue}
          title="启用定时自动清理"
          subtitle="已结单任务的临时目录按策略自动回收"
        >
          <AppleToggle size="sm" checked={autoEnabled} onChange={setAutoEnabled} ariaLabel="启用定时自动防爆盘策略" />
        </AppleGroupedRow>
        <AppleGroupedRow title="已结单目录保留" subtitle="超过该时长后自动清理（1–720 小时）">
          <input
            type="number"
            min={1}
            max={720}
            value={autoRetentionHours}
            onChange={(e) => setAutoRetentionHours(Math.max(1, Math.min(720, Number(e.target.value) || 8)))}
            aria-label="已结单目录保留小时数"
            className={NUM_CLS}
          />
          <span className="w-8 text-ink-muted">小时</span>
        </AppleGroupedRow>
        <AppleGroupedRow title="高水位应急阈值" subtitle="0 = 关闭；超线后优先回收大体积已结单目录">
          <input
            type="number"
            min={0}
            max={95}
            value={autoHighWatermarkPct}
            onChange={(e) => setAutoHighWatermarkPct(Math.max(0, Math.min(95, Number(e.target.value) || 0)))}
            aria-label="高水位应急阈值百分比"
            className={NUM_CLS}
          />
          <span className="w-8 text-ink-muted">%</span>
        </AppleGroupedRow>
        <AppleGroupedRow title="巡检间隔" subtitle="15–1440 分钟">
          <input
            type="number"
            min={15}
            max={1440}
            value={autoCheckIntervalMin}
            onChange={(e) => setAutoCheckIntervalMin(Math.max(15, Math.min(1440, Number(e.target.value) || 60)))}
            aria-label="巡检间隔分钟数"
            className={NUM_CLS}
          />
          <span className="w-8 text-ink-muted">分钟</span>
        </AppleGroupedRow>
        <div className="apple-grouped-row px-3.5 py-2.5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={savingPolicy || runningAutoNow}
            onClick={() => void handleSaveAutoPolicy()}
            className={`min-w-[92px] ${CTRL_SM} ${BTN_SECONDARY}`}
          >
            {savingPolicy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            保存策略
          </button>
          <button
            type="button"
            disabled={runningAutoNow || cleaning}
            onClick={() => void handleRunAutoCleanupNow()}
            className={`min-w-[128px] ${CTRL_SM} ${BTN_TINTED}`}
          >
            {runningAutoNow ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            立即按策略执行
          </button>
        </div>
      </AppleGroupedSection>

      {/* Manual cleanup scope — grouped switches */}
      <AppleGroupedSection title="手动清理内容">
        <AppleGroupedRow title="已结单超龄任务目录" subtitle="tasks/<id>，早于设定小时数">
          <input
            type="number"
            min={1}
            max={720}
            value={finishedTaskRetentionHours}
            onChange={(e) => setFinishedTaskRetentionHours(Math.max(1, Math.min(720, Number(e.target.value) || 8)))}
            onClick={(e) => e.stopPropagation()}
            aria-label="已结单任务目录小时数"
            className={NUM_CLS}
          />
          <span className="w-12 text-ink-muted">小时前</span>
          <AppleToggle size="sm" checked={pruneFinishedTasks} onChange={setPruneFinishedTasks} ariaLabel="清理已结单超龄任务目录" />
        </AppleGroupedRow>
        <AppleGroupedRow title="Docker 旧镜像与构建缓存">
          <AppleToggle size="sm" checked={pruneDockerImages} onChange={setPruneDockerImages} ariaLabel="清理 Docker 旧镜像与缓存" />
        </AppleGroupedRow>
        <AppleGroupedRow title="未挂载的孤儿旧卷">
          <AppleToggle size="sm" checked={pruneUnusedVolumes} onChange={setPruneUnusedVolumes} ariaLabel="清理未挂载孤儿旧卷" />
        </AppleGroupedRow>
        <AppleGroupedRow title="超龄对话缓存" subtitle="sessions/conv-*，早于设定天数">
          <input
            type="number"
            min={1}
            max={90}
            value={sessionExpireDays}
            onChange={(e) => setSessionExpireDays(Math.max(1, Math.min(90, Number(e.target.value) || 2)))}
            onClick={(e) => e.stopPropagation()}
            aria-label="超龄对话缓存天数"
            className={NUM_CLS}
          />
          <span className="w-12 text-ink-muted">天前</span>
          <AppleToggle size="sm" checked={pruneExpiredSessions} onChange={setPruneExpiredSessions} ariaLabel="清理超龄对话缓存" />
        </AppleGroupedRow>
      </AppleGroupedSection>

      {/* Node disk table */}
      <section>
        <div className="apple-section-header flex items-end justify-between gap-3">
          <h4 className="tabular-nums">节点（{okItems.length}/{items.length}）</h4>
          <button
            type="button"
            disabled={loading || cleaning || runningAutoNow || activePickedIds.length === 0}
            onClick={() => void handleCleanup(activePickedIds)}
            className={`min-w-[156px] ${CTRL_SM} font-normal tabular-nums ${BTN_PRIMARY}`}
          >
            {cleaning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            {cleaning ? '清理中…' : `手动清理已选 (${activePickedIds.length} 台)`}
          </button>
        </div>

        {loading && items.length === 0 ? (
          <div className="apple-inset-group py-10 flex items-center justify-center gap-2 text-[12px] text-ink-muted">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>正在检测各节点磁盘状态…</span>
          </div>
        ) : (
          <div className="apple-inset-group overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-[12.5px]">
              <thead>
                <tr>
                  <th className={`${TH_CLS} w-10 pl-3.5`}>
                    <input
                      type="checkbox"
                      aria-label="全选可清理节点"
                      checked={okItems.length > 0 && activePickedIds.length === okItems.length}
                      onChange={(e) => {
                        if (e.target.checked) {
                          const next: Record<string, boolean> = {};
                          for (const it of items) if (it.ok) next[it.node_id] = true;
                          setPickedIds(next);
                        } else {
                          setPickedIds({});
                        }
                      }}
                    />
                  </th>
                  <th className={TH_CLS}>节点</th>
                  <th className={`${TH_CLS} w-[230px]`}>根盘水位</th>
                  <th className={`${TH_BASE} text-right`}>任务目录 (tasks)</th>
                  <th className={`${TH_BASE} text-right`}>会话缓存 (可清超龄)</th>
                  <th className={`${TH_BASE} text-right`}>Docker 可回收</th>
                  <th className={`${TH_BASE} w-[100px] pr-3.5 text-right`}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y-[0.5px] divide-separator">
                {items.map((it) => {
                  const pctTextCls =
                    it.alert_level === 'critical'
                      ? 'text-danger font-semibold'
                      : it.alert_level === 'warn'
                        ? 'text-warning font-semibold'
                        : 'text-ink-secondary font-medium';
                  const dockerReclaimTotal = it.docker_images_reclaimable_bytes + it.docker_unused_volumes_bytes;
                  const picked = Boolean(pickedIds[it.node_id]);
                  return (
                    <tr
                      key={it.node_id}
                      className={`transition-colors ${picked && it.ok ? 'bg-brand-soft' : 'hover:bg-fill-3/60'}`}
                    >
                      <td className="py-2.5 pl-3.5 pr-2 align-middle">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${it.node_name}`}
                          disabled={!it.ok}
                          checked={picked}
                          onChange={(e) => setPickedIds((prev) => ({ ...prev, [it.node_id]: e.target.checked }))}
                        />
                      </td>
                      <td className="py-2.5 px-3 align-middle">
                        <div className="text-[13px] font-medium text-ink truncate">{it.node_name}</div>
                        <div className="text-[11.5px] text-ink-muted font-mono truncate">{it.host}</div>
                      </td>
                      <td className="py-2.5 px-3 align-middle">
                        {!it.ok ? (
                          <span className="text-[12px] text-danger inline-flex items-center gap-1.5" title={it.error}>
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">探测失败: {it.error?.slice(0, 48)}</span>
                          </span>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <AppleMeter
                                value={it.disk_used_pct}
                                {...meterThresholds(it.alert_level)}
                                className="flex-1"
                              />
                              <span className={`w-10 text-right text-[12px] tabular-nums shrink-0 ${pctTextCls}`}>
                                {it.disk_used_pct}%
                              </span>
                            </div>
                            <div className="text-[11px] text-ink-muted tabular-nums whitespace-nowrap">
                              已用 {formatBytes(it.disk_used_bytes)} · 剩 {formatBytes(it.disk_avail_bytes)}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 align-middle text-right tabular-nums text-ink-secondary">
                        {it.ok ? (
                          <>
                            <div>{formatBytes(it.tasks_bytes)}</div>
                            <div className="text-[11px] text-ink-muted whitespace-nowrap">
                              {it.tasks_dir_count} 个目录
                              {(it.tasks_reclaimable_count || 0) > 0 && (
                                <span className="ml-1 text-warning">
                                  · 超龄可清 {it.tasks_reclaimable_count} 个 ({formatBytes(it.tasks_reclaimable_bytes || 0)})
                                </span>
                              )}
                            </div>
                          </>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 align-middle text-right tabular-nums text-ink-secondary">
                        {it.ok ? (
                          <>
                            <div>{formatBytes(it.sessions_bytes)}</div>
                            <div className={`text-[11px] whitespace-nowrap ${it.sessions_old_count > 0 ? 'text-warning' : 'text-ink-muted'}`}>
                              超龄 {it.sessions_old_count} 个 ({formatBytes(it.sessions_old_bytes)})
                            </div>
                          </>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 align-middle text-right tabular-nums">
                        {it.ok ? (
                          dockerReclaimTotal > 0 ? (
                            <span className="text-ink font-semibold">
                              {formatBytes(dockerReclaimTotal)}
                              {it.docker_unused_volumes.length > 0 && (
                                <span className="block text-[11px] text-ink-muted font-normal">
                                  含 {it.docker_unused_volumes.length} 个旧卷
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-ink-muted inline-flex items-center gap-1">
                              <ShieldCheck className="w-3.5 h-3.5 text-success" /> 干净
                            </span>
                          )
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-3 pr-3.5 align-middle text-right">
                        <button
                          type="button"
                          disabled={!it.ok || cleaning}
                          onClick={() => void handleCleanup([it.node_id])}
                          className={`w-[76px] h-7 px-2 text-[12px] inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
                        >
                          单机瘦身
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={7}>
                      <AppleEmptyState compact icon={HardDrive} title="暂无纳管节点" description="接入节点后即可在这里查看磁盘水位并一键瘦身。" />
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Last cleanup results — grouped list, dot + text per node */}
      {lastResults && lastResults.length > 0 && (
        <AppleGroupedSection
          title={
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-success" />
              最近一次瘦身执行明细
            </span>
          }
        >
          {lastResults.map((r) => (
            <div key={r.node_id} className="apple-grouped-row min-h-[40px] px-3.5 py-2 flex items-center justify-between gap-3 text-[12px]">
              <span className="inline-flex items-center gap-2 min-w-0">
                <AppleStatusDot tone={r.ok ? 'ok' : 'error'} />
                <span className="font-medium text-ink truncate">{r.node_name}</span>
              </span>
              {r.ok ? (
                <span className="text-ink-secondary tabular-nums text-right">
                  {r.before_used_pct}% → {r.after_used_pct}% · 释放 {formatBytes(r.reclaimed_bytes)}
                  {(r.finished_tasks_removed?.length || 0) > 0 ? ` · 清任务目录 ${r.finished_tasks_removed?.length}` : ''}
                  {r.high_watermark_triggered ? ' · 触发高水位' : ''}
                  {r.expired_sessions_removed > 0 ? ` · 清会话 ${r.expired_sessions_removed}` : ''}
                </span>
              ) : (
                <span className="text-danger truncate max-w-[260px]" title={r.error}>
                  失败: {r.error}
                </span>
              )}
            </div>
          ))}
        </AppleGroupedSection>
      )}
    </div>
  );
};

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../api';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';
import { BTN_SECONDARY } from './ui';
import { formatBytes } from '../taskTemplates';
import type {
  SafeDeleteExecuteTaskResult,
  SafeDeletePreflightResponse,
  SafeDeleteRescuedCredential,
  SafeDeleteTaskTarget,
} from '../types';

export interface SafeDeleteModalTarget extends SafeDeleteTaskTarget {
  node_name?: string;
  task_name?: string;
  task_status?: string;
}

interface SafeDeleteTasksModalProps {
  open: boolean;
  targets: SafeDeleteModalTarget[];
  onClose: () => void;
  onDeleted: (summary: {
    deleted: number;
    failed: number;
    preserved: number;
    rescued: number;
    activities_deleted: number;
    deletedKeys: string[];
  }) => Promise<void> | void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const SafeDeleteTasksModal: React.FC<SafeDeleteTasksModalProps> = ({
  open,
  targets,
  onClose,
  onDeleted,
  notify,
}) => {
  const [scanRemoteDisk, setScanRemoteDisk] = useState(true);
  const [deleteRemoteTask, setDeleteRemoteTask] = useState(true);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState('');
  const [preflight, setPreflight] = useState<SafeDeletePreflightResponse | null>(null);
  const [selectedRescueHashes, setSelectedRescueHashes] = useState<Record<string, boolean>>({});

  const targetSignature = useMemo(
    () => targets.map((t) => `${t.node_id}:${t.task_id}`).sort().join(','),
    [targets],
  );

  const runPreflight = useCallback(
    async (withDiskScan: boolean) => {
      if (targets.length === 0) return;
      setLoading(true);
      setError('');
      try {
        const res = await apiFetch<SafeDeletePreflightResponse>('/api/sessions/safe-delete/preflight', {
          method: 'POST',
          body: JSON.stringify({
            targets: targets.map((t) => ({ node_id: t.node_id, task_id: t.task_id })),
            scan_remote_disk: withDiskScan,
          }),
        });
        setPreflight(res);
        const rescueMap: Record<string, boolean> = {};
        for (const it of res.items || []) {
          for (const rc of it.rescued_candidates || []) {
            rescueMap[rc.cred_hash] = true;
          }
        }
        setSelectedRescueHashes(rescueMap);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [targets],
  );

  useEffect(() => {
    if (!open || targets.length === 0) {
      setPreflight(null);
      setError('');
      return;
    }
    void runPreflight(scanRemoteDisk);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetSignature]);

  const allRescued = useMemo<SafeDeleteRescuedCredential[]>(() => {
    if (!preflight) return [];
    const list: SafeDeleteRescuedCredential[] = [];
    for (const it of preflight.items) {
      for (const rc of it.rescued_candidates || []) list.push(rc);
    }
    return list;
  }, [preflight]);

  const selectedRescued = useMemo(
    () => allRescued.filter((rc) => Boolean(selectedRescueHashes[rc.cred_hash])),
    [allRescued, selectedRescueHashes],
  );

  const deletableItems = useMemo(
    () => (preflight?.items || []).filter((it) => it.deletable),
    [preflight],
  );

  const handleConfirmExecute = async () => {
    if (deletableItems.length === 0) return;
    setExecuting(true);
    const ac = new AbortController();
    const timeoutId = window.setTimeout(() => ac.abort(), 95_000);
    try {
      const res = await apiFetch<{
        results: SafeDeleteExecuteTaskResult[];
        totals: {
          deleted: number;
          failed: number;
          preserved: number;
          rescued: number;
          activities_deleted: number;
        };
      }>('/api/sessions/safe-delete/execute', {
        method: 'POST',
        signal: ac.signal,
        body: JSON.stringify({
          targets: deletableItems.map((it) => ({ node_id: it.node_id, task_id: it.task_id })),
          rescued_credentials: selectedRescued,
          delete_remote_task: deleteRemoteTask,
        }),
      });
      const deletedKeys = (res.results || [])
        .filter((r) => r.ok)
        .map((r) => `${r.node_id}:${r.task_id}`);
      const firstErr = (res.results || []).find((r) => !r.ok)?.error;
      if (res.totals.deleted > 0) {
        const parts = [`已清理 ${res.totals.deleted} 个任务`];
        if (res.totals.preserved > 0) parts.push(`保留凭据 ${res.totals.preserved} 条`);
        if (res.totals.rescued > 0) parts.push(`补录 ${res.totals.rescued} 条`);
        if (res.totals.activities_deleted > 0) parts.push(`清理流水 ${res.totals.activities_deleted} 条`);
        if (res.totals.failed > 0) parts.push(`失败 ${res.totals.failed} 个${firstErr ? `（${firstErr}）` : ''}`);
        notify('success', parts.join(' · '));
      } else if (res.totals.rescued > 0 || res.totals.preserved > 0) {
        notify(
          'error',
          `已保留 ${res.totals.preserved + res.totals.rescued} 条凭据，任务未删除：${firstErr || '请重试'}`,
        );
      } else {
        notify('error', `清理未完成：${firstErr || '无符合条件任务'}`);
      }
      onClose();
      void Promise.resolve(onDeleted({ ...res.totals, deletedKeys })).catch(() => undefined);
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      notify(
        'error',
        isAbort
          ? '请求超时（95s），请刷新确认后重试'
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      window.clearTimeout(timeoutId);
      setExecuting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !executing && onClose()}
      title="清理旧任务"
      subtitle="删前自动保留已入池凭据与报告，仅限非运行中任务"
      maxWidth="max-w-4xl"
    >
      <div className="space-y-4 text-xs">
        {/* Controls Bar */}
        <div className="bg-subtle border border-line rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none text-ink">
              <input
                type="checkbox"
                disabled={loading || executing}
                checked={scanRemoteDisk}
                onChange={(e) => {
                  const next = e.target.checked;
                  setScanRemoteDisk(next);
                  void runPreflight(next);
                }}
              />
              <span className="font-medium">删前扫描磁盘遗漏凭据</span>
              <span className="text-[11px] text-ink-muted">（SSH 对比任务目录）</span>
            </label>
          </div>
          <button
            type="button"
            disabled={loading || executing}
            onClick={() => void runPreflight(scanRemoteDisk)}
            className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            重新预检
          </button>
        </div>

        {loading && (
          <div className="py-10 flex flex-col items-center justify-center gap-2 text-ink-muted">
            <Loader2 className="w-6 h-6 animate-spin text-brand-fg" />
            <div>
              正在预检 {targets.length} 个任务
              {scanRemoteDisk ? '并扫描磁盘...' : '...'}
            </div>
          </div>
        )}

        {!loading && error && (
          <div className="bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 rounded-xl px-4 py-3 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>预检失败：{error}</span>
          </div>
        )}

        {!loading && preflight && (
          <>
            {/* Summary KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="bg-subtle border border-line rounded-xl p-3">
                <div className="text-[11px] text-ink-muted">可清理任务</div>
                <div className="mt-1 text-lg font-bold text-ink tabular-nums">
                  {preflight.summary.deletable_tasks}
                  <span className="text-xs font-normal text-ink-muted"> / {preflight.summary.total_tasks}</span>
                </div>
                {preflight.summary.blocked_tasks > 0 && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-300 mt-0.5">
                    跳过 {preflight.summary.blocked_tasks} 个运行中
                  </div>
                )}
              </div>

              <div className="bg-subtle border border-line rounded-xl p-3">
                <div className="text-[11px] text-ink-muted flex items-center gap-1">
                  <HardDrive className="w-3 h-3" /> 预计释放空间
                </div>
                <div className="mt-1 text-lg font-bold text-ink tabular-nums">
                  {preflight.summary.total_remote_disk_bytes > 0
                    ? formatBytes(preflight.summary.total_remote_disk_bytes)
                    : '待清理'}
                </div>
                <div className="text-[11px] text-ink-muted mt-0.5 tabular-nums">
                  + {preflight.summary.total_archived_activities.toLocaleString()} 条主控流水
                </div>
              </div>

              <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-3">
                <div className="text-[11px] text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5" /> 保留凭据
                </div>
                <div className="mt-1 text-lg font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                  {preflight.summary.total_existing_credentials_to_preserve} 条
                </div>
                <div className="text-[11px] text-emerald-700/80 dark:text-emerald-300/80 mt-0.5">
                  凭据与报告均保留
                </div>
              </div>

              <div
                className={`rounded-xl p-3 border ${
                  allRescued.length > 0
                    ? 'bg-amber-500/15 border-amber-500/40'
                    : 'bg-subtle border-line'
                }`}
              >
                <div
                  className={`text-[11px] flex items-center gap-1 ${
                    allRescued.length > 0 ? 'text-amber-800 dark:text-amber-200 font-semibold' : 'text-ink-muted'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" /> 发现遗漏凭据
                </div>
                <div
                  className={`mt-1 text-lg font-bold tabular-nums ${
                    allRescued.length > 0 ? 'text-amber-700 dark:text-amber-300' : 'text-ink'
                  }`}
                >
                  {allRescued.length} 条
                </div>
                <div className="text-[11px] text-ink-muted mt-0.5">
                  {allRescued.length > 0 ? `已选补录 ${selectedRescued.length} 条` : '无遗漏'}
                </div>
              </div>
            </div>

            {/* Rescued Missed Credentials Panel */}
            {allRescued.length > 0 && (
              <div className="bg-amber-500/10 border border-amber-500/35 rounded-xl p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-200">
                    <KeyRound className="w-4 h-4" />
                    <span>
                      扫描发现 {allRescued.length} 条未入池凭据（清理时自动补录）
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        const next: Record<string, boolean> = {};
                        for (const rc of allRescued) next[rc.cred_hash] = true;
                        setSelectedRescueHashes(next);
                      }}
                      className="text-brand-fg hover:underline"
                    >
                      全选补录
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRescueHashes({})}
                      className="text-ink-muted hover:text-ink"
                    >
                      全部跳过
                    </button>
                  </div>
                </div>
                <div className="max-h-44 overflow-y-auto divide-y divide-amber-500/20 bg-surface/80 rounded-lg border border-amber-500/25">
                  {allRescued.map((rc) => (
                    <label
                      key={rc.cred_hash}
                      className="flex items-center justify-between gap-2 px-3 py-2 cursor-pointer hover:bg-subtle/60"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedRescueHashes[rc.cred_hash])}
                          onChange={(e) =>
                            setSelectedRescueHashes((prev) => ({
                              ...prev,
                              [rc.cred_hash]: e.target.checked,
                            }))
                          }
                        />
                        <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand-fg text-[10px] font-medium shrink-0">
                          {rc.label || rc.provider_group || rc.kind}
                        </span>
                        <span className="font-mono text-ink truncate">{rc.secret_masked}</span>
                      </div>
                      <span className="text-[11px] text-ink-muted truncate max-w-[240px]" title={rc.source_file}>
                        {rc.node_name} #{rc.task_id}
                        {rc.source_file ? ` · ${rc.source_file}` : ''}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {/* Per-Task Preflight Table */}
            <div className="border border-line rounded-xl overflow-hidden">
              <div className="max-h-64 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-subtle text-ink-muted sticky top-0 border-b border-line">
                    <tr>
                      <th className="py-2 px-3">节点 / 任务</th>
                      <th className="py-2 px-2">状态</th>
                      <th className="py-2 px-2 text-right">子机磁盘</th>
                      <th className="py-2 px-2 text-right">保护凭据</th>
                      <th className="py-2 px-2 text-right">主控流水</th>
                      <th className="py-2 px-3">查漏与保护状态</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {preflight.items.map((it) => (
                      <tr
                        key={`${it.node_id}:${it.task_id}`}
                        className={it.deletable ? 'bg-surface' : 'bg-rose-500/5 opacity-80'}
                      >
                        <td className="py-2 px-3 max-w-[240px]">
                          <div className="font-medium text-ink truncate" title={it.task_name}>
                            {it.task_name}
                          </div>
                          <div className="text-[11px] text-ink-muted font-mono">
                            {it.node_name} · #{it.task_id}
                          </div>
                        </td>
                        <td className="py-2 px-2 whitespace-nowrap">
                          <StatusBadge status={it.task_status} />
                        </td>
                        <td className="py-2 px-2 text-right font-mono tabular-nums whitespace-nowrap text-ink-secondary">
                          {it.remote_disk_bytes !== null ? formatBytes(it.remote_disk_bytes) : '-'}
                        </td>
                        <td className="py-2 px-2 text-right font-mono tabular-nums whitespace-nowrap text-emerald-600 dark:text-emerald-400">
                          {it.existing_credentials_count} 条
                        </td>
                        <td className="py-2 px-2 text-right font-mono tabular-nums whitespace-nowrap text-ink-muted">
                          {it.archived_activity_count.toLocaleString()}
                        </td>
                        <td className="py-2 px-3">
                          {!it.deletable ? (
                            <span className="text-rose-600 dark:text-rose-400 inline-flex items-center gap-1">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              {it.blocked_reason || '受保护禁止删除'}
                            </span>
                          ) : it.remote_scan_status === 'scanned' ? (
                            <span className="text-emerald-600 dark:text-emerald-400 inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              已扫 {it.remote_files_scanned ?? 0} 文件
                              {it.rescued_candidates.length > 0
                                ? ` · 捞出 ${it.rescued_candidates.length} 新 Key`
                                : ' · 无漏网'}
                              {it.has_task_report ? ' · 报告保留' : ''}
                            </span>
                          ) : it.remote_scan_status === 'error' ? (
                            <span
                              className="text-amber-600 dark:text-amber-300 inline-flex items-center gap-1"
                              title={it.remote_scan_error}
                            >
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              扫盘失败（已入池凭据仍保留）
                            </span>
                          ) : (
                            <span className="text-ink-muted">
                              已跳过磁盘扫漏{it.has_task_report ? ' · 报告保留' : ''}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Delete Mode Option */}
            <label className="flex items-center gap-2 text-ink-secondary cursor-pointer select-none pt-1">
              <input
                type="checkbox"
                disabled={executing}
                checked={deleteRemoteTask}
                onChange={(e) => setDeleteRemoteTask(e.target.checked)}
              />
              <span>
                同步删除子机任务文件以释放磁盘空间
              </span>
            </label>
          </>
        )}

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-line">
          <span className="text-[11px] text-ink-muted">
            已入池凭据与报告均不会丢失
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={executing}
              onClick={onClose}
              className={`px-3.5 py-2 text-xs ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={loading || executing || deletableItems.length === 0}
              onClick={() => void handleConfirmExecute()}
              className="px-4 py-2 rounded-lg text-xs font-medium bg-rose-600 hover:bg-rose-500 text-white inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              {executing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Trash2 className="w-3.5 h-3.5" />
              )}
              {executing
                ? '清理中...'
                : `确认清理 ${deletableItems.length} 个任务${
                    selectedRescued.length > 0 ? `（补录 ${selectedRescued.length} 条）` : ''
                  }`}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
};

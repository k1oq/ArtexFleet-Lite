import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../api';
import { BTN_PRIMARY, BTN_SECONDARY } from './ui';
import { formatBytes } from '../taskTemplates';
import type { NodeDiskCleanupResult, NodeDiskHealthItem } from '../types';

interface NodeDiskHealthPanelProps {
  selectedNodeIds?: string[];
  notify: (type: 'success' | 'error', msg: string) => void;
  autoLoad?: boolean;
}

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
  const [pruneDockerImages, setPruneDockerImages] = useState(true);
  const [pruneUnusedVolumes, setPruneUnusedVolumes] = useState(true);
  const [pruneExpiredSessions, setPruneExpiredSessions] = useState(false);
  const [sessionExpireDays, setSessionExpireDays] = useState(2);
  const [pickedIds, setPickedIds] = useState<Record<string, boolean>>({});
  const [lastResults, setLastResults] = useState<NodeDiskCleanupResult[] | null>(null);

  const loadHealth = useCallback(
    async (days = sessionExpireDays) => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({ session_expire_days: String(days) });
        if (selectedNodeIds && selectedNodeIds.length > 0) {
          qs.set('node_ids', selectedNodeIds.join(','));
        }
        const res = await apiFetch<{
          items: NodeDiskHealthItem[];
          checked_at: string;
          preserved_vault_total?: number;
        }>(`/api/cluster/disk-health?${qs.toString()}`);
        setItems(res.items || []);
        setCheckedAt(res.checked_at || '');
        if (typeof res.preserved_vault_total === 'number') setVaultCount(res.preserved_vault_total);
        // Auto-preselect nodes that have reclaimable space or warning/critical disk
        const nextPicked: Record<string, boolean> = {};
        for (const it of res.items || []) {
          if (
            it.ok &&
            (it.alert_level !== 'ok' ||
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
    [notify, selectedNodeIds, sessionExpireDays],
  );

  useEffect(() => {
    if (autoLoad) void loadHealth(sessionExpireDays);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLoad]);

  const activePickedIds = items.filter((it) => it.ok && pickedIds[it.node_id]).map((it) => it.node_id);

  const handleCleanup = async (targetNodeIds: string[]) => {
    if (targetNodeIds.length === 0) {
      notify('error', '请先勾选需要瘦身的节点');
      return;
    }
    if (!pruneDockerImages && !pruneUnusedVolumes && !pruneExpiredSessions) {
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
        };
      }>('/api/cluster/disk-cleanup', {
        method: 'POST',
        body: JSON.stringify({
          node_ids: targetNodeIds,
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
          res.totals.expired_sessions_removed > 0
            ? ` · 清理过期会话 ${res.totals.expired_sessions_removed} 个`
            : ''
        }`,
      );
      await loadHealth(sessionExpireDays);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  };

  const criticalCount = items.filter((i) => i.ok && i.alert_level === 'critical').length;
  const warnCount = items.filter((i) => i.ok && i.alert_level === 'warn').length;

  return (
    <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-brand-fg" />
            <span>节点磁盘清理</span>
            {criticalCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30">
                {criticalCount} 台高危 (≥85%)
              </span>
            )}
            {warnCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                {warnCount} 台预警 (≥75%)
              </span>
            )}
          </h3>
          <p className="text-xs text-ink-muted mt-0.5">
            仅清理废弃镜像、孤儿卷与过期缓存；删除旧任务请前往「会话」。
            {vaultCount !== null && (
              <span className="ml-2 text-emerald-600 dark:text-emerald-400">
                · 永久库已保护 {vaultCount} 条凭据
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {checkedAt && (
            <span className="text-[11px] text-ink-muted">
              检测于 {new Date(checkedAt).toLocaleTimeString()}
            </span>
          )}
          <button
            type="button"
            disabled={loading || cleaning}
            onClick={() => void loadHealth(sessionExpireDays)}
            className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            重新体检
          </button>
        </div>
      </div>

      {/* Cleanup Options Bar */}
      <div className="bg-subtle border border-line rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-4">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink">
            <input
              type="checkbox"
              checked={pruneDockerImages}
              onChange={(e) => setPruneDockerImages(e.target.checked)}
            />
            <span>清理 Docker 废弃旧镜像 & 缓存</span>
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink">
            <input
              type="checkbox"
              checked={pruneUnusedVolumes}
              onChange={(e) => setPruneUnusedVolumes(e.target.checked)}
            />
            <span>清理未挂载孤儿旧卷</span>
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink">
            <input
              type="checkbox"
              checked={pruneExpiredSessions}
              onChange={(e) => setPruneExpiredSessions(e.target.checked)}
            />
            <span>清理超龄对话缓存</span>
            <input
              type="number"
              min={1}
              max={90}
              value={sessionExpireDays}
              onChange={(e) => setSessionExpireDays(Math.max(1, Math.min(90, Number(e.target.value) || 2)))}
              onClick={(e) => e.stopPropagation()}
              className="w-12 px-1.5 py-0.5 text-center rounded border border-line bg-surface text-ink text-xs"
            />
            <span className="text-ink-muted">天前 (sessions/conv-*)</span>
          </label>
        </div>

        <button
          type="button"
          disabled={loading || cleaning || activePickedIds.length === 0}
          onClick={() => void handleCleanup(activePickedIds)}
          className={`px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_PRIMARY} disabled:opacity-50`}
        >
          {cleaning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          {cleaning ? '清理中...' : `清理已选 (${activePickedIds.length} 台)`}
        </button>
      </div>

      {/* Node Disk Table */}
      {loading && items.length === 0 ? (
        <div className="py-10 flex items-center justify-center gap-2 text-xs text-ink-muted">
          <Loader2 className="w-4 h-4 animate-spin text-brand-fg" />
          <span>正在检测各节点磁盘状态...</span>
        </div>
      ) : (
        <div className="border border-line rounded-xl overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-subtle text-ink-muted border-b border-line">
              <tr>
                <th className="py-2.5 px-3 w-8">
                  <input
                    type="checkbox"
                    checked={items.filter((i) => i.ok).length > 0 && activePickedIds.length === items.filter((i) => i.ok).length}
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
                <th className="py-2.5 px-3">节点</th>
                <th className="py-2.5 px-3">根盘水位</th>
                <th className="py-2.5 px-3 text-right">任务目录 (tasks)</th>
                <th className="py-2.5 px-3 text-right">会话缓存 (可清超龄)</th>
                <th className="py-2.5 px-3 text-right">Docker 可回收</th>
                <th className="py-2.5 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((it) => {
                const barCls =
                  it.alert_level === 'critical'
                    ? 'bg-rose-500'
                    : it.alert_level === 'warn'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500';
                const pctTextCls =
                  it.alert_level === 'critical'
                    ? 'text-rose-600 dark:text-rose-400 font-bold'
                    : it.alert_level === 'warn'
                      ? 'text-amber-600 dark:text-amber-300 font-semibold'
                      : 'text-emerald-600 dark:text-emerald-400 font-medium';
                const dockerReclaimTotal = it.docker_images_reclaimable_bytes + it.docker_unused_volumes_bytes;
                return (
                  <tr key={it.node_id} className="hover:bg-subtle/50">
                    <td className="py-2.5 px-3">
                      <input
                        type="checkbox"
                        disabled={!it.ok}
                        checked={Boolean(pickedIds[it.node_id])}
                        onChange={(e) =>
                          setPickedIds((prev) => ({ ...prev, [it.node_id]: e.target.checked }))
                        }
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-ink">{it.node_name}</div>
                      <div className="text-[11px] text-ink-muted font-mono">{it.host}</div>
                    </td>
                    <td className="py-2.5 px-3 min-w-[180px]">
                      {!it.ok ? (
                        <span className="text-rose-500 inline-flex items-center gap-1" title={it.error}>
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          探测失败: {it.error?.slice(0, 48)}
                        </span>
                      ) : (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px] tabular-nums">
                            <span className={pctTextCls}>{it.disk_used_pct}%</span>
                            <span className="text-ink-muted">
                              已用 {formatBytes(it.disk_used_bytes)} / 剩 {formatBytes(it.disk_avail_bytes)}
                            </span>
                          </div>
                          <div className="w-full h-1.5 rounded-full bg-subtle overflow-hidden border border-line/60">
                            <div
                              className={`h-full rounded-full ${barCls}`}
                              style={{ width: `${Math.min(100, Math.max(2, it.disk_used_pct))}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-ink-secondary">
                      {it.ok ? (
                        <>
                          <div>{formatBytes(it.tasks_bytes)}</div>
                          <div className="text-[10px] text-ink-muted">{it.tasks_dir_count} 个任务目录</div>
                        </>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-ink-secondary">
                      {it.ok ? (
                        <>
                          <div>{formatBytes(it.sessions_bytes)}</div>
                          <div className="text-[10px] text-amber-600 dark:text-amber-300">
                            超龄 {it.sessions_old_count} 个 ({formatBytes(it.sessions_old_bytes)})
                          </div>
                        </>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {it.ok ? (
                        dockerReclaimTotal > 0 ? (
                          <span className="text-sky-600 dark:text-sky-400 font-semibold">
                            {formatBytes(dockerReclaimTotal)}
                            {it.docker_unused_volumes.length > 0 && (
                              <span className="block text-[10px] text-ink-muted font-normal">
                                含 {it.docker_unused_volumes.length} 个旧卷
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-ink-muted inline-flex items-center gap-1">
                            <ShieldCheck className="w-3 h-3 text-emerald-500" /> 干净
                          </span>
                        )
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        disabled={!it.ok || cleaning}
                        onClick={() => void handleCleanup([it.node_id])}
                        className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY} disabled:opacity-40`}
                      >
                        单机瘦身
                      </button>
                    </td>
                  </tr>
                );
              })}
              {items.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-ink-muted">
                    暂无纳管节点
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Last Cleanup Results */}
      {lastResults && lastResults.length > 0 && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-3 space-y-1.5 text-xs">
          <div className="font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" /> 最近一次瘦身执行明细
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
            {lastResults.map((r) => (
              <div key={r.node_id} className="flex items-center justify-between gap-2 bg-surface/80 rounded px-2.5 py-1.5 border border-line/60">
                <span className="font-medium text-ink">{r.node_name}</span>
                {r.ok ? (
                  <span className="text-emerald-700 dark:text-emerald-300 tabular-nums">
                    {r.before_used_pct}% → {r.after_used_pct}% · 释放 {formatBytes(r.reclaimed_bytes)}
                    {r.expired_sessions_removed > 0 ? ` · 清会话 ${r.expired_sessions_removed}` : ''}
                  </span>
                ) : (
                  <span className="text-rose-500 truncate max-w-[200px]" title={r.error}>
                    失败: {r.error}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

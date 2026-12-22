import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { AppleSegmented } from './AppleKit';
import { Drawer } from './Drawer';
import { StatusBadge } from './StatusBadge';
import { BTN_DESTRUCTIVE_QUIET, BTN_GHOST, BTN_PRIMARY, BTN_SECONDARY } from './ui';
import type { PendingInterceptItem, PendingScopeItem } from '../types';

export interface ApprovalDrawerProps {
  open: boolean;
  onClose: () => void;
  onChanged?: () => void | Promise<void>;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onOpenPolicySettings?: () => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type ApprovalFilter = 'all' | 'intercepts' | 'scopes';

interface InterceptBatchDecideResponse {
  ok?: boolean;
  error?: string;
  decided?: number;
  failed?: number;
  results?: Array<{
    node_id: string;
    ok?: boolean;
    count?: number;
    decided?: number;
    failed?: number;
    error?: string;
  }>;
}

interface ScopeBatchDecideResponse {
  ok?: boolean;
  error?: string;
  decided?: number;
  failed?: number;
  results?: Array<{
    node_id: string;
    task_id?: string;
    ok?: boolean;
    approved?: number;
    failed?: number;
    error?: string;
  }>;
}

function evaluateInterceptBatchResult(
  res: InterceptBatchDecideResponse,
  expectedCount: number,
): { okCount: number; failCount: number; errors: string[] } {
  const errors: string[] = [];
  const topFailed = Math.max(0, Number(res.failed || 0));
  const hasTopError = res.ok === false || Boolean(res.error);
  if (res.error) errors.push(res.error);

  if (expectedCount > 0 && (!Array.isArray(res.results) || res.results.length === 0)) {
    if (errors.length === 0) errors.push('服务端未返回有效审批结果');
    return { okCount: 0, failCount: Math.max(expectedCount, topFailed), errors };
  }

  const results = Array.isArray(res.results) ? res.results : [];
  let rowOk = 0;
  let rowFail = 0;
  for (const r of results) {
    const cnt = Math.max(1, Number(r.count ?? r.decided ?? 1));
    const rFailed = Math.max(0, Number(r.failed || 0));
    if (r.ok !== true || rFailed > 0) {
      const f = Math.max(rFailed, r.ok !== true ? cnt : 0);
      rowFail += f;
      rowOk += Math.max(0, cnt - f);
      errors.push(r.error ? `节点 ${r.node_id}: ${r.error}` : `节点 ${r.node_id} 审批失败`);
    } else {
      rowOk += cnt;
    }
  }

  const unaccounted = Math.max(0, expectedCount - (rowOk + rowFail));
  let failCount = Math.max(rowFail, topFailed);
  if (unaccounted > 0) {
    failCount += unaccounted;
  }
  if (hasTopError && failCount === 0) {
    failCount = Math.max(1, expectedCount - rowOk);
  }

  if (failCount > 0 && errors.length === 0) {
    errors.push(`工具拦截失败 ${failCount} 条`);
  }
  return { okCount: Math.max(0, rowOk), failCount, errors };
}

function evaluateScopeBatchResult(
  res: ScopeBatchDecideResponse,
  expectedCount: number,
  actionLabel: string,
): { okCount: number; failCount: number; errors: string[] } {
  const errors: string[] = [];
  const decided = Math.max(0, Number(res.decided || 0));
  const topFailed = Math.max(0, Number(res.failed || 0));
  const hasTopError = res.ok === false || Boolean(res.error);
  if (res.error) errors.push(res.error);

  if (expectedCount > 0 && (!Array.isArray(res.results) || res.results.length === 0)) {
    if (errors.length === 0) errors.push(`服务端未返回有效${actionLabel}结果`);
    return { okCount: 0, failCount: Math.max(expectedCount, topFailed), errors };
  }

  const results = Array.isArray(res.results) ? res.results : [];
  let rowFailed = 0;
  for (const r of results) {
    const rf = Math.max(0, Number(r.failed || 0));
    if (r.ok !== true || rf > 0) {
      rowFailed += Math.max(rf, 1);
      errors.push(r.error ? r.error : `节点 ${r.node_id} ${actionLabel}失败`);
    }
  }

  let failCount = Math.max(topFailed, rowFailed);
  if (hasTopError && failCount === 0) {
    failCount = Math.max(1, expectedCount - decided);
  }
  if (expectedCount > 0 && decided <= 0 && failCount === 0) {
    failCount = expectedCount;
    errors.push(`未确认任何${actionLabel}生效`);
  }
  if (failCount > 0 && errors.length === 0) {
    errors.push(`${actionLabel}失败 ${failCount} 条`);
  }
  return { okCount: failCount > 0 && decided === 0 ? 0 : decided, failCount, errors };
}

function formatToolInputSummary(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const direct = obj.command ?? obj.cmd ?? obj.url ?? obj.path ?? obj.query;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  return String(val ?? '');
}

function formatScopeKind(kind?: string): string {
  switch ((kind || '').toLowerCase()) {
    case 'root_domain':
      return '根域名';
    case 'subdomain':
      return '子域名';
    case 'ip':
      return 'IP';
    case 'cidr':
      return '网段';
    case 'url':
      return 'URL';
    default:
      return kind || '域名';
  }
}

export const ApprovalDrawer: React.FC<ApprovalDrawerProps> = ({
  open,
  onClose,
  onChanged,
  onOpenSession,
  onOpenPolicySettings,
  notify,
}) => {
  const [filter, setFilter] = useState<ApprovalFilter>('all');
  const [pending, setPending] = useState<PendingInterceptItem[]>([]);
  const [pendingScopes, setPendingScopes] = useState<PendingScopeItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [interceptsError, setInterceptsError] = useState('');
  const [scopesError, setScopesError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({});
  const [approvingAll, setApprovingAll] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const reqSeqRef = useRef(0);
  const actedInSessionRef = useRef(false);
  const autoCloseScheduledRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const loadPending = useCallback(async (forceRefresh = false) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    const suffix = forceRefresh ? '?refresh=1' : '';
    const [pRes, sRes] = await Promise.allSettled([
      apiFetch<{ pending: PendingInterceptItem[] }>(`/api/intercepts/pending${suffix}`),
      apiFetch<{ pending_scopes: PendingScopeItem[] }>(`/api/intercepts/pending-scopes${suffix}`),
    ]);

    if (seq !== reqSeqRef.current) return;

    if (pRes.status === 'fulfilled') {
      setPending(Array.isArray(pRes.value.pending) ? pRes.value.pending : []);
      setInterceptsError('');
    } else {
      const msg = pRes.reason instanceof Error ? pRes.reason.message : String(pRes.reason);
      setInterceptsError(msg || '获取工具拦截列表失败');
    }

    if (sRes.status === 'fulfilled') {
      setPendingScopes(Array.isArray(sRes.value.pending_scopes) ? sRes.value.pending_scopes : []);
      setScopesError('');
    } else {
      const msg = sRes.reason instanceof Error ? sRes.reason.message : String(sRes.reason);
      setScopesError(msg || '获取扩域授权列表失败');
    }

    setHasLoaded(true);
    setLoading(false);
  }, []);

  useEffect(() => {
    if (open) {
      actedInSessionRef.current = false;
      autoCloseScheduledRef.current = false;
      setFilter('all');
      setActionError('');
      void loadPending(false);
    } else {
      reqSeqRef.current += 1;
      actedInSessionRef.current = false;
      autoCloseScheduledRef.current = false;
      setHasLoaded(false);
      setInterceptsError('');
      setScopesError('');
      setActionError('');
    }
  }, [open, loadPending]);

  const totalCount = pending.length + pendingScopes.length;
  const hasApiError = Boolean(interceptsError || scopesError || actionError);

  useEffect(() => {
    if (!open || !actedInSessionRef.current || !hasLoaded || loading || hasApiError || totalCount > 0) {
      autoCloseScheduledRef.current = false;
      return;
    }
    if (autoCloseScheduledRef.current) return;
    autoCloseScheduledRef.current = true;
    const timer = window.setTimeout(() => {
      autoCloseScheduledRef.current = false;
      onCloseRef.current();
    }, 700);
    return () => {
      window.clearTimeout(timer);
      autoCloseScheduledRef.current = false;
    };
  }, [open, hasLoaded, loading, hasApiError, totalCount]);

  const scopeGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        groupKey: string;
        nodeId: string;
        nodeName: string;
        taskId: string;
        taskName: string;
        items: PendingScopeItem[];
      }
    >();
    for (const sc of pendingScopes) {
      const tid = String(sc.task_id);
      const gk = `${sc._node_id}::${tid}`;
      let g = map.get(gk);
      if (!g) {
        g = {
          groupKey: gk,
          nodeId: sc._node_id,
          nodeName: sc._node_name,
          taskId: tid,
          taskName: sc._task_name || `任务 #${tid}`,
          items: [],
        };
        map.set(gk, g);
      }
      g.items.push(sc);
    }
    return Array.from(map.values());
  }, [pendingScopes]);

  const setKeyBusy = (key: string, busy: boolean) => {
    setBusyMap((prev) => {
      if (busy) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleDecideIntercept = async (item: PendingInterceptItem, decision: 'allowed' | 'denied') => {
    const key = `int:${item._node_id}:${item.id}`;
    setKeyBusy(key, true);
    setActionError('');
    try {
      await apiFetch('/api/intercepts/decide', {
        method: 'POST',
        body: JSON.stringify({
          node_id: item._node_id,
          pending_id: item.id,
          decision,
        }),
      });
      setPending((prev) => prev.filter((p) => !(p._node_id === item._node_id && p.id === item.id)));
      if (decision === 'allowed') {
        actedInSessionRef.current = true;
      }
      notify('success', `已${decision === 'allowed' ? '批准' : '拒绝'} ${item._node_name} 请求 #${item.id}`);
      await loadPending(true);
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify('error', msg);
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleDecideScopeOne = async (sc: PendingScopeItem, action: 'approve' | 'dismiss') => {
    const key = `sc:${sc._node_id}:${sc.task_id}:${sc.id}`;
    setKeyBusy(key, true);
    setActionError('');
    try {
      await apiFetch('/api/intercepts/pending-scopes/decide', {
        method: 'POST',
        body: JSON.stringify({
          node_id: sc._node_id,
          pending_scope_id: sc.id,
          task_id: sc.task_id,
          value: sc.value,
          action,
        }),
      });
      setPendingScopes((prev) =>
        prev.filter((x) => !(x._node_id === sc._node_id && x.id === sc.id && String(x.task_id) === String(sc.task_id))),
      );
      if (action === 'approve') {
        actedInSessionRef.current = true;
      }
      notify('success', `已${action === 'approve' ? '批准扩域' : '忽略'} ${sc.value}`);
      await loadPending(true);
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify('error', msg);
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleApproveScopeTask = async (
    groupKey: string,
    nodeId: string,
    taskId: string,
    expectedCount: number,
    label: string,
  ) => {
    const key = `grp_approve:${groupKey}`;
    setKeyBusy(key, true);
    setActionError('');
    try {
      const res = await apiFetch<ScopeBatchDecideResponse>(
        '/api/intercepts/pending-scopes/batch-decide',
        {
          method: 'POST',
          body: JSON.stringify({
            approve_all_tasks: [{ node_id: nodeId, task_id: taskId }],
          }),
        },
      );
      const { okCount, failCount, errors } = evaluateScopeBatchResult(res, expectedCount, '扩域批准');
      if (failCount > 0) {
        const msg = `${label}部分失败：成功 ${okCount} 条，失败 ${failCount} 条${
          errors.length > 0 ? `（${errors.slice(0, 2).join('；')}）` : ''
        }`;
        setActionError(msg);
        notify('error', msg);
      } else {
        actedInSessionRef.current = true;
        notify('success', `${label}已批准 ${okCount} 条`);
      }
      await loadPending(true);
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify('error', msg);
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleDismissScopeTask = async (groupKey: string, items: PendingScopeItem[], label: string) => {
    const key = `grp_dismiss:${groupKey}`;
    setKeyBusy(key, true);
    setActionError('');
    try {
      const res = await apiFetch<ScopeBatchDecideResponse>(
        '/api/intercepts/pending-scopes/batch-decide',
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'dismiss',
            items: items.map((s) => ({ node_id: s._node_id, pending_scope_id: s.id })),
          }),
        },
      );
      const { okCount, failCount, errors } = evaluateScopeBatchResult(res, items.length, '扩域忽略');
      if (failCount > 0) {
        const msg = `${label}忽略部分失败：成功 ${okCount} 条，失败 ${failCount} 条${
          errors.length > 0 ? `（${errors.slice(0, 2).join('；')}）` : ''
        }`;
        setActionError(msg);
        notify('error', msg);
      } else {
        notify('success', `${label}已忽略 ${okCount} 条`);
      }
      await loadPending(true);
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify('error', msg);
    } finally {
      setKeyBusy(key, false);
    }
  };

  const showIntercepts = filter === 'all' || filter === 'intercepts';
  const showScopes = filter === 'all' || filter === 'scopes';

  const visiblePending = showIntercepts ? pending : [];
  const visibleScopeGroups = showScopes ? scopeGroups : [];
  const visibleScopesCount = showScopes ? pendingScopes.length : 0;
  const visibleBatchCount = visiblePending.length + visibleScopesCount;

  const handleApproveVisibleAll = async () => {
    if (visibleBatchCount === 0 || approvingAll) return;
    setApprovingAll(true);
    setActionError('');
    try {
      let okTotal = 0;
      let failTotal = 0;
      const errDetails: string[] = [];

      const requests: Array<Promise<void>> = [];

      if (visiblePending.length > 0) {
        requests.push(
          apiFetch<InterceptBatchDecideResponse>('/api/intercepts/batch-decide', {
            method: 'POST',
            body: JSON.stringify({
              decision: 'allowed',
              items: visiblePending.map((p) => ({ node_id: p._node_id, pending_id: p.id })),
            }),
          })
            .then((res) => {
              const ev = evaluateInterceptBatchResult(res, visiblePending.length);
              okTotal += ev.okCount;
              failTotal += ev.failCount;
              errDetails.push(...ev.errors);
            })
            .catch((err) => {
              failTotal += visiblePending.length;
              errDetails.push(err instanceof Error ? err.message : String(err));
            }),
        );
      }

      if (visibleScopeGroups.length > 0) {
        requests.push(
          apiFetch<ScopeBatchDecideResponse>('/api/intercepts/pending-scopes/batch-decide', {
            method: 'POST',
            body: JSON.stringify({
              approve_all_tasks: visibleScopeGroups.map((g) => ({
                node_id: g.nodeId,
                task_id: g.taskId,
              })),
            }),
          })
            .then((res) => {
              const ev = evaluateScopeBatchResult(res, visibleScopesCount, '扩域批准');
              okTotal += ev.okCount;
              failTotal += ev.failCount;
              errDetails.push(...ev.errors);
            })
            .catch((err) => {
              failTotal += visibleScopesCount;
              errDetails.push(err instanceof Error ? err.message : String(err));
            }),
        );
      }

      await Promise.all(requests);

      if (failTotal > 0 || okTotal === 0) {
        const summary = `批量批准存在失败：成功 ${okTotal} 条，失败 ${Math.max(failTotal, okTotal === 0 ? visibleBatchCount : 0)} 条${
          errDetails.length > 0 ? `（${errDetails.slice(0, 2).join('；')}）` : ''
        }`;
        setActionError(summary);
        notify('error', summary);
      } else {
        actedInSessionRef.current = true;
        const scopeLabel =
          filter === 'intercepts'
            ? `全部 ${okTotal} 条工具拦截`
            : filter === 'scopes'
              ? `全部 ${okTotal} 条扩域请求`
              : `全部 ${okTotal} 条待审批项`;
        notify('success', `已批准${scopeLabel}`);
      }

      await loadPending(true);
      await onChanged?.();
    } finally {
      setApprovingAll(false);
    }
  };

  const batchApproveLabel =
    filter === 'intercepts'
      ? `批准全部拦截 (${visiblePending.length})`
      : filter === 'scopes'
        ? `批准全部扩域 (${visibleScopesCount})`
        : `全部批准 (${totalCount})`;

  const headerExtra = (
    <div className="flex items-center gap-1.5">
      {onOpenPolicySettings && (
        <button
          type="button"
          onClick={() => {
            onCloseRef.current();
            onOpenPolicySettings();
          }}
          className={`h-7 min-w-[92px] px-2.5 text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
          <span>审批策略</span>
        </button>
      )}
      <button
        type="button"
        disabled={loading}
        onClick={() => {
          setActionError('');
          void loadPending(true);
        }}
        title="刷新待审批"
        aria-label="刷新待审批"
        className={`w-7 h-7 inline-flex items-center justify-center shrink-0 !rounded-full ${BTN_GHOST}`}
      >
        <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
      </button>
    </div>
  );

  const footer =
    visibleBatchCount > 0 ? (
      <button
        type="button"
        disabled={approvingAll || loading}
        onClick={() => void handleApproveVisibleAll()}
        className={`w-full h-9 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums ${BTN_PRIMARY}`}
      >
        {approvingAll ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
        <span>{approvingAll ? '正在批准…' : batchApproveLabel}</span>
      </button>
    ) : undefined;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="待审批"
      subtitle={
        hasLoaded
          ? totalCount > 0
            ? `工具拦截 ${pending.length} · 扩域请求 ${pendingScopes.length}`
            : hasApiError
              ? '存在异常或失败项，请检查后重试'
              : '当前无待处理请求'
          : '正在拉取各节点待审批请求…'
      }
      maxWidth="max-w-lg"
      headerExtra={headerExtra}
      footer={footer}
    >
      <div className="space-y-4">
        {/* Error Banners (Never silently swallow API or business failures) */}
        {(interceptsError || scopesError || actionError) && (
          <div className="rounded-[12px] bg-warning-soft p-3 text-[12px] leading-[17px] text-ink-secondary space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-warning" />
                <div className="space-y-1 min-w-0 break-words">
                  {interceptsError && <div>工具拦截列表拉取失败：{interceptsError}</div>}
                  {scopesError && <div>扩域请求列表拉取失败：{scopesError}</div>}
                  {actionError && <div>{actionError}</div>}
                </div>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  setActionError('');
                  void loadPending(true);
                }}
                className={`h-7 min-w-[60px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center shrink-0 whitespace-nowrap ${BTN_SECONDARY}`}
              >
                重试
              </button>
            </div>
          </div>
        )}

        {/* Filter Segmented Control */}
        {totalCount > 0 && (
          <div className="flex items-center justify-between gap-2">
            <AppleSegmented<ApprovalFilter>
              size="sm"
              full
              value={filter}
              onChange={setFilter}
              ariaLabel="筛选待审批类型"
              options={[
                { value: 'all', label: '全部', badge: totalCount },
                { value: 'intercepts', label: '工具拦截', badge: pending.length },
                { value: 'scopes', label: '扩域请求', badge: pendingScopes.length },
              ]}
            />
          </div>
        )}

        {/* Loading Initial State */}
        {loading && !hasLoaded && (
          <div className="py-16 flex flex-col items-center justify-center gap-2.5 text-[12px] text-ink-muted">
            <Loader2 className="w-5 h-5 animate-spin text-ink-muted" />
            <span>正在拉取待审批列表…</span>
          </div>
        )}

        {/* Empty All-Handled State */}
        {hasLoaded && !loading && totalCount === 0 && !hasApiError && (
          <div className="py-16 flex flex-col items-center justify-center gap-2 text-center sc-enter">
            <div className="w-12 h-12 mb-1 rounded-full bg-success-soft text-success grid place-items-center">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div className="text-[13.5px] font-semibold text-ink">
              {actedInSessionRef.current ? '已全部处理 · 顶栏提醒已自动隐藏' : '当前无待审批请求'}
            </div>
            {actedInSessionRef.current && (
              <p className="text-[12px] text-ink-muted">抽屉即将自动关闭</p>
            )}
          </div>
        )}

        {/* Empty Filter Slice State */}
        {hasLoaded && !loading && totalCount > 0 && visibleBatchCount === 0 && (
          <div className="py-12 text-center text-[12px] text-ink-muted rounded-[12px] bg-fill-3/60">
            {filter === 'intercepts' ? '当前无待审批的工具拦截' : '当前无待审批的扩域请求'}
          </div>
        )}

        {/* Section 1: Tool Intercepts */}
        {showIntercepts && pending.length > 0 && (
          <div className="space-y-2.5">
            {filter === 'all' && (
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink-muted px-1">
                <ShieldAlert className="w-3.5 h-3.5 text-danger" />
                <span>工具拦截 ({pending.length})</span>
              </div>
            )}
            {pending.map((item) => {
              const key = `int:${item._node_id}:${item.id}`;
              const busy = Boolean(busyMap[key]) || approvingAll;
              const riskLevel = String(item.risk?.level || 'medium').toLowerCase();
              const summary = formatToolInputSummary(item.tool_input);
              return (
                <div
                  key={key}
                  className="apple-card p-3.5 space-y-2.5 text-[12px]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="h-[20px] px-2 inline-flex items-center rounded-[6px] bg-fill-3 text-ink font-semibold whitespace-nowrap">
                        {item._node_name}
                      </span>
                      <span className="font-mono text-[11.5px] text-ink-muted truncate tabular-nums">
                        #{item.id}
                        {item.task_id ? ` · 任务 ${item.task_id}` : ''}
                      </span>
                      <StatusBadge status={riskLevel} label={riskLevel.toUpperCase()} />
                    </div>
                    <code className="h-[20px] px-1.5 inline-flex items-center rounded-[6px] bg-warning-soft font-mono text-[11px] font-medium text-warning shrink-0">
                      {item.tool_name}
                    </code>
                  </div>

                  {(item.agent_name || item.reason) && (
                    <div className="text-[11.5px] text-ink-muted leading-snug">
                      {item.agent_name && <span className="font-mono mr-2">{item.agent_name}</span>}
                      {item.reason && <span>{item.reason}</span>}
                    </div>
                  )}

                  {summary && (
                    <pre className="apple-console !rounded-[9px] px-3 py-2 text-[11.5px] leading-[17px] overflow-x-auto max-h-28 whitespace-pre-wrap break-all">
                      {summary}
                    </pre>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div>
                      {item.task_id && onOpenSession && (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenSession(item._node_id, String(item.task_id));
                            onCloseRef.current();
                          }}
                          className={`h-7 min-w-[72px] px-2 text-[12px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                        >
                          <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                          <span>看会话</span>
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecideIntercept(item, 'denied')}
                        className={`h-7 min-w-[64px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_DESTRUCTIVE_QUIET}`}
                      >
                        <X className="w-3 h-3 shrink-0" />
                        <span>拒绝</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecideIntercept(item, 'allowed')}
                        className="h-7 min-w-[64px] px-2.5 rounded-[9px] bg-success-soft hover:brightness-95 dark:hover:brightness-125 active:scale-[0.97] text-success text-[12px] font-semibold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 disabled:opacity-50 transition"
                      >
                        <Check className="w-3 h-3 shrink-0" />
                        <span>批准</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Section 2: Pending Scopes */}
        {showScopes && scopeGroups.length > 0 && (
          <div className="space-y-2.5">
            {filter === 'all' && (
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink-muted px-1">
                <Globe className="w-3.5 h-3.5 text-warning" />
                <span>扩域请求 ({pendingScopes.length})</span>
              </div>
            )}
            {scopeGroups.map((grp) => {
              const expanded = expandedGroups[grp.groupKey] ?? grp.items.length <= 5;
              const grpApproveBusy = Boolean(busyMap[`grp_approve:${grp.groupKey}`]) || approvingAll;
              const grpDismissBusy = Boolean(busyMap[`grp_dismiss:${grp.groupKey}`]) || approvingAll;
              return (
                <div
                  key={grp.groupKey}
                  className="apple-card overflow-hidden text-[12px]"
                >
                  <div className="px-3.5 py-2.5 apple-hairline-b space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedGroups((prev) => ({ ...prev, [grp.groupKey]: !expanded }))
                        }
                        className="flex items-center gap-1.5 min-w-0 text-left hover:opacity-80 transition-opacity"
                      >
                        {expanded ? (
                          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-ink-muted" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-ink-muted" />
                        )}
                        <span className="h-[20px] px-2 inline-flex items-center rounded-[6px] bg-fill-3 text-ink font-semibold shrink-0">
                          {grp.nodeName}
                        </span>
                        <span className="font-medium text-ink truncate" title={grp.taskName}>
                          {grp.taskName}
                        </span>
                      </button>
                      <span className="h-[20px] px-2 inline-flex items-center rounded-full bg-warning-soft text-warning text-[11px] font-semibold tabular-nums shrink-0">
                        {grp.items.length} 条
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <div>
                        {onOpenSession && (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenSession(grp.nodeId, grp.taskId);
                              onCloseRef.current();
                            }}
                            className={`h-7 min-w-[72px] px-2 text-[12px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                          >
                            <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                            <span>看会话</span>
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={grpDismissBusy || grpApproveBusy}
                          onClick={() =>
                            void handleDismissScopeTask(grp.groupKey, grp.items, `${grp.nodeName} ${grp.taskName}`)
                          }
                          className={`h-7 min-w-[64px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                        >
                          {grpDismissBusy ? '处理中…' : '全忽略'}
                        </button>
                        <button
                          type="button"
                          disabled={grpApproveBusy || grpDismissBusy}
                          onClick={() =>
                            void handleApproveScopeTask(
                              grp.groupKey,
                              grp.nodeId,
                              grp.taskId,
                              grp.items.length,
                              `${grp.nodeName} ${grp.taskName}`,
                            )
                          }
                          className="h-7 min-w-[76px] px-2.5 rounded-[9px] bg-success-soft hover:brightness-95 dark:hover:brightness-125 active:scale-[0.97] text-success text-[12px] font-semibold inline-flex items-center justify-center whitespace-nowrap shrink-0 disabled:opacity-50 transition"
                        >
                          {grpApproveBusy ? '批准中…' : '全部批准'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {expanded ? (
                    <div className="divide-y divide-separator max-h-64 overflow-y-auto scrollbar-stable">
                      {grp.items.map((sc) => {
                        const rowKey = `sc:${sc._node_id}:${sc.task_id}:${sc.id}`;
                        const rowBusy = Boolean(busyMap[rowKey]) || grpApproveBusy || grpDismissBusy;
                        return (
                          <div
                            key={rowKey}
                            className="px-3.5 min-h-[40px] py-1.5 flex items-center justify-between gap-2 hover:bg-fill-3/50 transition-colors"
                          >
                            <div className="flex items-center gap-1.5 min-w-0 flex-1">
                              <span className="apple-chip !h-[18px] !px-1.5 !text-[10.5px] shrink-0">
                                {formatScopeKind(sc.kind)}
                              </span>
                              <span className="font-mono text-ink truncate" title={sc.value}>
                                {sc.value}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleDecideScopeOne(sc, 'dismiss')}
                                className={`h-6 min-w-[48px] px-2 text-[11.5px] inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                              >
                                忽略
                              </button>
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleDecideScopeOne(sc, 'approve')}
                                className="h-6 min-w-[48px] px-2 rounded-[7px] bg-success-soft hover:brightness-95 dark:hover:brightness-125 active:scale-[0.97] text-success text-[11.5px] font-semibold inline-flex items-center justify-center whitespace-nowrap shrink-0 disabled:opacity-50 transition"
                              >
                                批准
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="px-3.5 py-2.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-muted">
                      {grp.items.slice(0, 4).map((sc) => (
                        <span
                          key={`${sc._node_id}:${sc.task_id}:${sc.id}`}
                          className="apple-chip font-mono"
                        >
                          {sc.value}
                        </span>
                      ))}
                      {grp.items.length > 4 && <span>等 {grp.items.length} 项</span>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Drawer>
  );
};

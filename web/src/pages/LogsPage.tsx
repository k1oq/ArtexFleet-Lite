import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Inbox,
  ListChecks,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../api';
import {
  APPLE_TINTS,
  AppleEmptyState,
  AppleIconBadge,
  AppleSegmented,
  AppleStatusDot,
  type AppleStatusTone,
} from '../components/AppleKit';
import { ConfirmModal } from '../components/ConfirmModal';
import { CopyButton } from '../components/CopyButton';
import {
  BTN_DESTRUCTIVE_QUIET,
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SECONDARY,
  INPUT_CLS,
  SELECT_CLS,
} from '../components/ui';
import type { FleetLogCategory, FleetLogLevel, FleetLogRecord, JobRecord, NodePublic } from '../types';

export interface LogsPageProps {
  isActive?: boolean;
  nodes: NodePublic[];
  jobs: JobRecord[];
  onRefreshJobs: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
  embedded?: boolean;
}

type LogSubTab = 'events' | 'jobs' | 'containers';

const CATEGORY_LABELS: Record<FleetLogCategory, string> = {
  file_watch: '附件调度',
  dispatch: '批量分发',
  template: '模板库',
  llm: 'LLM 模型',
  sub2api: '网关接入',
  session: '任务会话',
  intercept: '拦截审批',
  sync: '巡检同步',
  node: '节点管理',
  kb: '知识库',
  system: '系统设置',
};

/** Level column: fixed-width dot + text (never color alone). */
const LEVEL_META: Record<FleetLogLevel, { tone: AppleStatusTone; label: string; text: string }> = {
  info: { tone: 'info', label: 'INFO', text: 'text-ink-muted' },
  warn: { tone: 'warn', label: 'WARN', text: 'text-warning' },
  error: { tone: 'error', label: 'ERROR', text: 'text-danger' },
};

const LEVEL_FILTER_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'info', label: 'Info' },
  { value: 'warn', label: 'Warn' },
  { value: 'error', label: 'Error' },
];

/** Job / node / step status → semantic dot tone + short label. */
const STATUS_META: Record<string, { tone: AppleStatusTone; label: string }> = {
  running: { tone: 'busy', label: '运行中' },
  deploying: { tone: 'busy', label: '部署中' },
  queued: { tone: 'info', label: '排队中' },
  online: { tone: 'info', label: '在线' },
  completed: { tone: 'ok', label: '已完成' },
  done: { tone: 'ok', label: '已完成' },
  success: { tone: 'ok', label: '成功' },
  partial: { tone: 'warn', label: '部分成功' },
  paused: { tone: 'warn', label: '已暂停' },
  timeout: { tone: 'error', label: '已超时' },
  error: { tone: 'error', label: '异常' },
  failed: { tone: 'error', label: '失败' },
  stopped: { tone: 'idle', label: '已停止' },
  pending: { tone: 'idle', label: '等待中' },
  skipped: { tone: 'idle', label: '已跳过' },
  unknown: { tone: 'idle', label: '未知' },
};

function statusMeta(status: string): { tone: AppleStatusTone; label: string } {
  return STATUS_META[String(status || '').toLowerCase()] || { tone: 'idle', label: status || '未知' };
}

const StatusCell: React.FC<{ status: string; className?: string }> = ({ status, className = '' }) => {
  const meta = statusMeta(status);
  return (
    <span className={`inline-flex items-center gap-1.5 text-[12px] text-ink-secondary whitespace-nowrap shrink-0 ${className}`.trim()}>
      <AppleStatusDot tone={meta.tone} live={meta.tone === 'busy'} />
      <span className="truncate">{meta.label}</span>
    </span>
  );
};

/* ---------- Console.app-style log surface ---------- */

const TS_RE =
  /^(\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?|\[?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]?)\s+/;
const ERR_RE = /\b(ERROR|ERR|FATAL|PANIC|CRITICAL|Traceback|Exception)\b/i;
const WARN_RE = /\b(WARN|WARNING)\b/i;

const ConsoleView: React.FC<{ text: string; placeholder?: boolean; className?: string }> = ({
  text,
  placeholder = false,
  className = '',
}) => {
  const lines = useMemo(() => {
    if (placeholder) return [];
    return text.split('\n').map((line) => {
      const m = TS_RE.exec(line);
      const ts = m ? m[1] : '';
      const body = m ? line.slice(m[0].length) : line;
      const level: 'error' | 'warn' | 'info' = ERR_RE.test(body) ? 'error' : WARN_RE.test(body) ? 'warn' : 'info';
      return { ts, body, level };
    });
  }, [text, placeholder]);
  const hasTs = lines.some((l) => l.ts);

  return (
    <div
      role="log"
      className={`apple-console px-3.5 py-3 text-[11.5px] leading-[1.6] overflow-auto ${className}`.trim()}
    >
      {placeholder ? (
        <div className="text-[#8e8e93]">{text}</div>
      ) : (
        lines.map((l, i) => (
          <div key={i} className="flex gap-3 min-w-0">
            {hasTs && (
              <span className="shrink-0 text-[#8e8e93] tabular-nums select-none whitespace-nowrap">{l.ts}</span>
            )}
            <span
              className={`flex-1 min-w-0 whitespace-pre-wrap break-all ${
                l.level === 'error' ? 'text-[#ff6961]' : l.level === 'warn' ? 'text-[#ffb340]' : ''
              }`}
            >
              {l.body || '\u00a0'}
            </span>
          </div>
        ))
      )}
    </div>
  );
};

export const LogsPage: React.FC<LogsPageProps> = ({
  isActive = true,
  nodes,
  jobs,
  onRefreshJobs,
  notify,
  embedded = false,
}) => {
  const [subTab, setSubTab] = useState<LogSubTab>('events');

  // Tab 1: Fleet Operation & Scheduler Events
  const [events, setEvents] = useState<FleetLogRecord[]>([]);
  const [eventsTotal, setEventsTotal] = useState(0);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [levelFilter, setLevelFilter] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Tab 2: Batch Jobs
  const [jobList, setJobList] = useState<JobRecord[]>(jobs);
  const [selectedJobId, setSelectedJobId] = useState<string>(() => jobs[0]?.id || '');
  const [selectedJobDetail, setSelectedJobDetail] = useState<JobRecord | null>(null);
  const [selectedJobNodeId, setSelectedJobNodeId] = useState('');
  const [loadingJob, setLoadingJob] = useState(false);

  // Tab 3: Container Logs (standalone only)
  const [containerNodeId, setContainerNodeId] = useState<string>(() => {
    const sshNode = nodes.find((n) => n.has_ssh_password || n.has_ssh_private_key);
    return sshNode?.id || nodes[0]?.id || '';
  });
  const [serviceName, setServiceName] = useState('');
  const [tailLines, setTailLines] = useState(200);
  const [containerLogText, setContainerLogText] = useState('');
  const [containerFilter, setContainerFilter] = useState('');
  const [loadingContainer, setLoadingContainer] = useState(false);
  const [containerError, setContainerError] = useState('');

  useEffect(() => {
    if (embedded && subTab === 'containers') {
      setSubTab('events');
    }
  }, [embedded, subTab]);

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const qs = new URLSearchParams();
      if (levelFilter) qs.set('level', levelFilter);
      if (catFilter) qs.set('category', catFilter);
      if (nodeFilter) qs.set('node_id', nodeFilter);
      if (keyword.trim()) qs.set('q', keyword.trim());
      qs.set('limit', '150');
      const res = await apiFetch<{ events: FleetLogRecord[]; total: number }>(`/api/logs/events?${qs.toString()}`);
      setEvents(res.events || []);
      setEventsTotal(res.total || 0);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEvents(false);
    }
  }, [levelFilter, catFilter, nodeFilter, keyword, notify]);

  useEffect(() => {
    if (!isActive || subTab !== 'events') return;
    void loadEvents();
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      if (!document.hidden) void loadEvents();
    }, 10_000);
    return () => window.clearInterval(id);
  }, [isActive, subTab, autoRefresh, loadEvents]);

  const handleClearEvents = async () => {
    setClearing(true);
    try {
      const res = await apiFetch<{ cleared: number }>('/api/logs/events', { method: 'DELETE' });
      notify('success', `已清空 ${res.cleared} 条操作事件`);
      setClearConfirmOpen(false);
      await loadEvents();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  // Sync recent jobs
  const loadJobsList = useCallback(async () => {
    try {
      const res = await apiFetch<{ jobs: JobRecord[] }>('/api/jobs?limit=50');
      setJobList(res.jobs || []);
      if (!selectedJobId && res.jobs?.[0]?.id) {
        setSelectedJobId(res.jobs[0].id);
      }
      await onRefreshJobs();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  }, [selectedJobId, onRefreshJobs, notify]);

  const loadJobDetail = useCallback(
    async (jobId: string) => {
      if (!jobId) {
        setSelectedJobDetail(null);
        return;
      }
      setLoadingJob(true);
      try {
        const res = await apiFetch<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}`);
        setSelectedJobDetail(res.job);
        setSelectedJobNodeId((prev) =>
          res.job.nodes?.some((n) => n.node_id === prev) ? prev : res.job.nodes?.[0]?.node_id || '',
        );
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingJob(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    setJobList(jobs);
    if (!selectedJobId && jobs[0]?.id) {
      setSelectedJobId(jobs[0].id);
    }
  }, [jobs, selectedJobId]);

  useEffect(() => {
    if (subTab === 'jobs' && selectedJobId) {
      void loadJobDetail(selectedJobId);
    }
  }, [subTab, selectedJobId, loadJobDetail]);

  const selectedNodeObj = useMemo(
    () => nodes.find((n) => n.id === containerNodeId) ?? null,
    [nodes, containerNodeId],
  );

  const hasSshCreds = Boolean(
    selectedNodeObj && (selectedNodeObj.has_ssh_password || selectedNodeObj.has_ssh_private_key),
  );

  const handlePullContainerLogs = async () => {
    if (!containerNodeId) return;
    setLoadingContainer(true);
    setContainerError('');
    try {
      const qs = new URLSearchParams({ tail: String(tailLines) });
      if (serviceName.trim()) qs.set('service', serviceName.trim());
      const res = await apiFetch<{ logs: string }>(
        `/api/nodes/${encodeURIComponent(containerNodeId)}/logs?${qs.toString()}`,
      );
      setContainerLogText(res.logs || '（返回日志为空）');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setContainerError(msg);
      notify('error', msg);
    } finally {
      setLoadingContainer(false);
    }
  };

  const filteredContainerLines = useMemo(() => {
    if (!containerLogText) return '';
    const q = containerFilter.trim().toLowerCase();
    if (!q) return containerLogText;
    const matched = containerLogText
      .split('\n')
      .filter((line) => line.toLowerCase().includes(q));
    return matched.length > 0 ? matched.join('\n') : `（无匹配 "${containerFilter.trim()}" 的日志行）`;
  }, [containerLogText, containerFilter]);

  const activeJobNode = useMemo(
    () =>
      selectedJobDetail?.nodes?.find((n) => n.node_id === selectedJobNodeId) ||
      selectedJobDetail?.nodes?.[0] ||
      null,
    [selectedJobDetail, selectedJobNodeId],
  );

  const tabOptions = useMemo(() => {
    if (embedded) {
      return [
        { value: 'events' as const, label: '操作事件' },
        { value: 'jobs' as const, label: '批量作业' },
      ];
    }
    return [
      { value: 'events' as const, label: '操作事件' },
      { value: 'jobs' as const, label: '批量作业' },
      { value: 'containers' as const, label: '容器日志' },
    ];
  }, [embedded]);

  return (
    <div className={embedded ? 'space-y-4 text-[13px]' : 'space-y-5 text-[13px]'}>
      {/* Header + Segmented Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {!embedded && <h2 className="text-[17px] font-semibold tracking-[-0.01em] text-ink">日志</h2>}
          <AppleSegmented<LogSubTab>
            size="sm"
            value={subTab}
            onChange={setSubTab}
            options={tabOptions}
            ariaLabel="日志类型"
          />
        </div>
      </div>

      {/* SubTab 1: Fleet Operation & Scheduler Events */}
      {subTab === 'events' && (
        <div className="space-y-3">
          {/* Filter bar: compact search · level segmented · selects · actions */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
              <div className="relative w-48 sm:w-56">
                <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void loadEvents();
                  }}
                  placeholder="搜索标题、详情或节点…"
                  aria-label="搜索操作事件"
                  className={`${INPUT_CLS} pl-8 !h-[28px] text-[12px]`}
                />
              </div>

              <AppleSegmented<string>
                size="sm"
                value={levelFilter}
                onChange={setLevelFilter}
                options={LEVEL_FILTER_OPTIONS}
                ariaLabel="日志级别"
              />

              <select
                value={catFilter}
                onChange={(e) => setCatFilter(e.target.value)}
                aria-label="分类"
                className={`${SELECT_CLS} !w-28 !h-[28px] !px-2 text-[12px]`}
              >
                <option value="">全部分类</option>
                {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>

              <select
                value={nodeFilter}
                onChange={(e) => setNodeFilter(e.target.value)}
                aria-label="节点"
                className={`${SELECT_CLS} !w-32 !h-[28px] !px-2 text-[12px]`}
              >
                <option value="">全部节点</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary cursor-pointer whitespace-nowrap select-none">
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                  className="w-3.5 h-3.5 accent-[var(--apple-blue)]"
                />
                <span>自动刷新</span>
              </label>

              <button
                type="button"
                disabled={loadingEvents}
                onClick={() => void loadEvents()}
                className={`h-7 min-w-[68px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingEvents ? 'animate-spin' : ''}`} />
                <span>刷新</span>
              </button>

              <button
                type="button"
                disabled={eventsTotal === 0}
                onClick={() => setClearConfirmOpen(true)}
                className={`h-7 min-w-[84px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 disabled:opacity-40 ${BTN_DESTRUCTIVE_QUIET}`}
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                <span>清空 ({eventsTotal})</span>
              </button>
            </div>
          </div>

          {/* Event table (lists-and-tables.md › Desktop): opaque card, quiet header, hairline rows */}
          <div className="apple-card overflow-hidden">
            {events.length === 0 ? (
              <AppleEmptyState
                compact
                icon={Inbox}
                title="暂无操作事件"
                description={
                  levelFilter || catFilter || nodeFilter || keyword.trim()
                    ? '当前筛选条件下没有记录，可放宽条件后再试。'
                    : '调度、分发与系统操作产生的事件会显示在这里。'
                }
              />
            ) : (
              <>
                <div className="hidden sm:flex items-center gap-3 px-3.5 h-7 apple-hairline-b text-[11px] font-medium text-ink-muted bg-fill-3/40">
                  <span className="w-[64px] shrink-0">级别</span>
                  <span className="w-[136px] shrink-0">时间</span>
                  <span className="w-[76px] shrink-0">分类</span>
                  <span className="flex-1 min-w-0">事件</span>
                  <span className="shrink-0 tabular-nums">
                    {events.length} / {eventsTotal}
                  </span>
                </div>
                {events.map((ev) => {
                  const lv = LEVEL_META[ev.level] || LEVEL_META.info;
                  return (
                    <div
                      key={ev.id}
                      className="apple-grouped-row px-3.5 py-2 flex flex-wrap sm:flex-nowrap items-start gap-x-3 gap-y-1 transition-colors hover:bg-fill-3/50"
                    >
                      <span className={`w-[64px] h-[18px] shrink-0 inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.02em] ${lv.text}`}>
                        <AppleStatusDot tone={lv.tone} />
                        {lv.label}
                      </span>
                      <span className="w-[136px] h-[18px] shrink-0 inline-flex items-center text-[11.5px] font-mono text-ink-muted tabular-nums whitespace-nowrap">
                        {new Date(ev.ts).toLocaleString('zh-CN', { hour12: false })}
                      </span>
                      <span className="w-[76px] h-[18px] shrink-0 inline-flex items-center text-[12px] text-ink-secondary truncate">
                        {CATEGORY_LABELS[ev.category] || ev.category}
                      </span>
                      <div className="basis-full sm:basis-auto flex-1 min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0 leading-[18px]">
                          {ev.node_name && (
                            <span className="apple-chip !h-[18px] !px-1.5 !text-[11px] bg-brand-soft text-brand-fg">
                              {ev.node_name}
                            </span>
                          )}
                          <span className="text-[13px] font-medium text-ink break-words">{ev.title}</span>
                        </div>
                        {ev.detail && (
                          <div className="text-[11.5px] leading-[1.55] font-mono text-ink-muted whitespace-pre-wrap break-all">
                            {ev.detail}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </div>
      )}

      {/* SubTab 2: Batch Jobs Execution Logs */}
      {subTab === 'jobs' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-4 apple-card overflow-hidden">
            <div className="px-3.5 h-10 apple-hairline-b flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold text-ink tabular-nums">
                近期作业 <span className="font-normal text-ink-muted">{jobList.length}</span>
              </span>
              <button
                type="button"
                onClick={() => void loadJobsList()}
                className={`h-7 px-2 text-[12px] inline-flex items-center gap-1 whitespace-nowrap ${BTN_GHOST}`}
              >
                <RefreshCw className="w-3.5 h-3.5" /> 刷新
              </button>
            </div>
            <div className={`p-1.5 overflow-y-auto scrollbar-stable ${embedded ? 'max-h-[380px]' : 'max-h-[65vh]'}`}>
              {jobList.length === 0 ? (
                <AppleEmptyState compact icon={ListChecks} title="暂无批量作业" description="从节点页发起批量操作后，记录会出现在这里。" />
              ) : (
                jobList.map((j) => {
                  const active = selectedJobId === j.id;
                  return (
                    <button
                      key={j.id}
                      type="button"
                      onClick={() => setSelectedJobId(j.id)}
                      aria-current={active ? 'true' : undefined}
                      className={`w-full text-left px-2.5 py-2 rounded-[9px] transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${
                        active ? 'bg-brand-soft' : 'hover:bg-fill-3/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12.5px] font-semibold text-ink truncate">{j.kind}</span>
                        <StatusCell status={j.status} className="w-[76px] justify-end" />
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-0.5 text-[11.5px] text-ink-muted tabular-nums">
                        <span className="whitespace-nowrap">
                          成功 {j.succeeded_nodes}/{j.total_nodes}
                          {j.failed_nodes > 0 && <span className="text-danger">{` · 失败 ${j.failed_nodes}`}</span>}
                        </span>
                        <span className="font-mono whitespace-nowrap">{j.created_at.slice(5, 19).replace('T', ' ')}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-8 apple-card p-4 space-y-3.5 min-h-[360px]">
            {loadingJob ? (
              <div className="py-16 flex items-center justify-center gap-2 text-ink-muted">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>正在加载作业日志…</span>
              </div>
            ) : !selectedJobDetail ? (
              <AppleEmptyState icon={Terminal} title="未选择作业" description="请在左侧选择一条批量作业查看详细日志。" />
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 apple-hairline-b">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <AppleIconBadge icon={Terminal} color={APPLE_TINTS.graphite} size="sm" />
                    <span className="font-mono font-semibold text-[15px] tracking-[-0.01em] text-ink truncate">{selectedJobDetail.kind}</span>
                    <StatusCell status={selectedJobDetail.status} />
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadJobDetail(selectedJobDetail.id)}
                    className={`h-7 min-w-[84px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> 刷新详情
                  </button>
                </div>

                {selectedJobDetail.nodes && selectedJobDetail.nodes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="作业节点">
                    {selectedJobDetail.nodes.map((n) => {
                      const on = activeJobNode?.node_id === n.node_id;
                      return (
                        <button
                          key={n.node_id}
                          type="button"
                          role="tab"
                          aria-selected={on}
                          onClick={() => setSelectedJobNodeId(n.node_id)}
                          className={`h-7 px-2.5 rounded-full text-[12px] inline-flex items-center gap-1.5 whitespace-nowrap transition-colors active:scale-[0.97] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${
                            on ? 'bg-brand-soft text-brand-fg font-medium' : 'bg-fill-3 text-ink-secondary hover:bg-fill-2 hover:text-ink'
                          }`}
                        >
                          <AppleStatusDot tone={statusMeta(n.status).tone} />
                          <span>{n.node_name}</span>
                          <span className="opacity-75 text-[11px]">{statusMeta(n.status).label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {activeJobNode && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1.5 min-w-0">
                        {activeJobNode.steps.map((s) => (
                          <span
                            key={s.key}
                            className={`apple-chip max-w-full ${
                              s.status === 'success' ? 'text-ink' : s.status === 'failed' ? 'bg-danger-soft text-danger' : 'text-ink-muted'
                            }`}
                          >
                            <AppleStatusDot
                              tone={s.status === 'success' ? 'ok' : s.status === 'failed' ? 'error' : statusMeta(s.status).tone}
                            />
                            <span className="truncate">
                              {s.label}: {s.detail || s.status}
                            </span>
                          </span>
                        ))}
                      </div>
                      {activeJobNode.log_text && <CopyButton text={activeJobNode.log_text} />}
                    </div>

                    {activeJobNode.error && (
                      <div className="flex items-start gap-2 px-3 py-2 rounded-[9px] bg-danger-soft text-danger text-[12px] font-mono break-all">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-[2px]" />
                        <span>{activeJobNode.error}</span>
                      </div>
                    )}

                    <ConsoleView
                      text={activeJobNode.log_text || '（该节点暂无终端输出）'}
                      placeholder={!activeJobNode.log_text}
                      className={embedded ? 'max-h-[260px]' : 'max-h-[48vh]'}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* SubTab 3: Container Logs (standalone only) */}
      {!embedded && subTab === 'containers' && (
        <div className="apple-card p-4 space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-52">
              <label className="block text-[12px] text-ink-secondary font-medium mb-1">目标服务器节点</label>
              <select
                value={containerNodeId}
                onChange={(e) => {
                  setContainerNodeId(e.target.value);
                  setContainerLogText('');
                  setContainerError('');
                }}
                className={SELECT_CLS}
              >
                {nodes.length === 0 && <option value="">暂无节点</option>}
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({n.host})
                  </option>
                ))}
              </select>
            </div>

            <div className="w-40">
              <label className="block text-[12px] text-ink-secondary font-medium mb-1">容器服务</label>
              <select
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
                className={SELECT_CLS}
              >
                <option value="">全部容器</option>
                <option value="artex">artex</option>
                <option value="artex-runner">artex-runner</option>
                <option value="postgres">postgres</option>
              </select>
            </div>

            <div className="w-28">
              <label className="block text-[12px] text-ink-secondary font-medium mb-1">尾部行数</label>
              <select
                value={tailLines}
                onChange={(e) => setTailLines(Number(e.target.value))}
                className={SELECT_CLS}
              >
                <option value={100}>100 行</option>
                <option value={200}>200 行</option>
                <option value={500}>500 行</option>
                <option value={1000}>1000 行</option>
              </select>
            </div>

            <div className="flex-1 min-w-[180px]">
              <label className="block text-[12px] text-ink-secondary font-medium mb-1">关键词过滤</label>
              <input
                value={containerFilter}
                onChange={(e) => setContainerFilter(e.target.value)}
                placeholder="本地实时过滤，如 error / timeout…"
                className={INPUT_CLS}
              />
            </div>

            <button
              type="button"
              disabled={!containerNodeId || !hasSshCreds || loadingContainer}
              onClick={() => void handlePullContainerLogs()}
              className={`h-9 min-w-[116px] px-4 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingContainer ? 'animate-spin' : ''}`} />
              <span>{loadingContainer ? '拉取中…' : '拉取容器日志'}</span>
            </button>
          </div>

          {selectedNodeObj && !hasSshCreds && (
            <div className="flex items-start gap-2 px-3 py-2.5 rounded-[9px] bg-warning-soft text-warning text-[12px]">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-[1px]" />
              <span>
                节点「{selectedNodeObj.name}」未配置 SSH 凭据，请先在「节点」中补充后再拉取容器日志。
              </span>
            </div>
          )}

          {containerError && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-[9px] bg-danger-soft text-danger text-[12px] font-mono break-all">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-[2px]" />
              <span>{containerError}</span>
            </div>
          )}

          <div className="space-y-1.5">
            {containerLogText && (
              <div className="flex items-center justify-between text-[11.5px] text-ink-muted">
                <span className="tabular-nums">共 {filteredContainerLines.split('\n').length} 行输出</span>
                <CopyButton text={filteredContainerLines} />
              </div>
            )}
            <ConsoleView
              text={filteredContainerLines || '请选择具备 SSH 凭据的节点并点击「拉取容器日志」'}
              placeholder={!filteredContainerLines}
              className="max-h-[58vh]"
            />
          </div>
        </div>
      )}

      <ConfirmModal
        open={clearConfirmOpen}
        onClose={() => setClearConfirmOpen(false)}
        onConfirm={() => void handleClearEvents()}
        title="清空操作事件"
        message={`确认清空全部 ${eventsTotal} 条操作事件？不会影响节点容器日志或任务数据。`}
        confirmLabel="确认清空"
        busy={clearing}
        danger
      />
    </div>
  );
};

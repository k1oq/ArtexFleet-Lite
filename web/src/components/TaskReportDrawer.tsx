import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Code2,
  Download,
  FileCode2,
  FileText,
  LayoutList,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { apiFetch, withTokenQuery } from '../api';
import { parseArtexReportMarkdown } from '../reportParser';
import type { TaskReportRecord } from '../types';
import { CopyButton } from './CopyButton';
import { CredentialPoolBadgeProvider } from './CredentialPoolBadgeContext';
import { Drawer } from './Drawer';
import { MarkdownContent } from './MarkdownContent';
import { StructuredReportView } from './StructuredReportView';
import { BTN_SECONDARY } from './ui';

type ReportViewMode = 'structured' | 'rendered' | 'raw';

export interface TaskReportDrawerProps {
  open: boolean;
  onClose: () => void;
  nodeId: string;
  nodeName?: string;
  taskId: string;
  taskName?: string;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const TaskReportDrawer: React.FC<TaskReportDrawerProps> = ({
  open,
  onClose,
  nodeId,
  nodeName,
  taskId,
  taskName,
  notify,
}) => {
  const [report, setReport] = useState<TaskReportRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [staleError, setStaleError] = useState('');
  const [viewMode, setViewMode] = useState<ReportViewMode>('structured');
  const reqRef = useRef(0);

  const fetchReport = useCallback(
    async (forceRefresh = false) => {
      if (!nodeId || !taskId) return;
      const reqId = ++reqRef.current;
      setLoading(true);
      setError('');
      if (forceRefresh) setStaleError('');
      try {
        const qs = forceRefresh ? '?refresh=1' : '';
        const res = await apiFetch<{ report: TaskReportRecord; stale_error?: string }>(
          `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/report${qs}`,
        );
        if (reqId !== reqRef.current) return;
        setReport(res.report || null);
        setStaleError(res.stale_error || '');
        if (res.stale_error) {
          notify('error', `拉取最新报告失败（已显示缓存）：${res.stale_error}`);
        } else if (forceRefresh) {
          notify('success', '已刷新最新任务报告');
        }
      } catch (err) {
        if (reqId !== reqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        if (forceRefresh) {
          notify('error', `刷新报告失败：${msg}`);
        }
      } finally {
        if (reqId === reqRef.current) {
          setLoading(false);
        }
      }
    },
    [nodeId, taskId, notify],
  );

  useEffect(() => {
    if (!open || !nodeId || !taskId) {
      reqRef.current += 1;
      setLoading(false);
      return;
    }
    setReport(null);
    setError('');
    setStaleError('');
    setViewMode('structured');
    void fetchReport(false);
    return () => {
      reqRef.current += 1;
    };
  }, [open, nodeId, taskId, fetchReport]);

  const parsedReport = useMemo(
    () => (report?.markdown ? parseArtexReportMarkdown(report.markdown) : null),
    [report?.markdown],
  );

  const effectiveViewMode: ReportViewMode =
    viewMode === 'structured' && !parsedReport?.isStructured ? 'rendered' : viewMode;

  const handleDownloadMd = () => {
    if (!report?.markdown) return;
    const blob = new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${report.node_name || nodeName || nodeId}_task${report.task_id || taskId}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const displayTitle = taskName || report?.task_name || `任务 #${taskId}`;
  const displayNode = nodeName || report?.node_name || nodeId;
  const exportKey = encodeURIComponent(`${nodeId}:${taskId}`);

  const subtitleParts = [
    `${displayNode} · #${taskId}`,
    report ? `漏洞 ${report.findings_count}` : '',
    report?.fetched_at ? `更新于 ${new Date(report.fetched_at).toLocaleString()}` : '',
  ].filter(Boolean);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={`任务报告 · ${displayTitle}`}
      subtitle={subtitleParts.join(' · ')}
      maxWidth="max-w-4xl"
    >
      <CredentialPoolBadgeProvider autoFetchIfMissing notify={notify}>
        <div className="space-y-4">
          {/* Toolbar: Segmented view mode + fixed-width actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line">
            <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 text-xs shrink-0">
              <button
                type="button"
                disabled={!parsedReport?.isStructured}
                onClick={() => setViewMode('structured')}
                title={!parsedReport?.isStructured ? '当前报告不支持结构化解析' : '结构化视图'}
                className={`h-7 px-2.5 rounded-md inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors ${
                  effectiveViewMode === 'structured'
                    ? 'bg-surface text-ink font-medium shadow-2xs'
                    : 'text-ink-secondary hover:text-ink disabled:opacity-40 disabled:cursor-not-allowed'
                }`}
              >
                <LayoutList className="w-3.5 h-3.5 shrink-0" />
                <span>结构化</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('rendered')}
                className={`h-7 px-2.5 rounded-md inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors ${
                  effectiveViewMode === 'rendered'
                    ? 'bg-surface text-ink font-medium shadow-2xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5 shrink-0" />
                <span>预览</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('raw')}
                className={`h-7 px-2.5 rounded-md inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors ${
                  effectiveViewMode === 'raw'
                    ? 'bg-surface text-ink font-medium shadow-2xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                <span>Markdown</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchReport(true)}
                className={`h-8 min-w-[92px] px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`} />
                <span>{loading ? '刷新中…' : '刷新最新'}</span>
              </button>

              {report?.markdown && <CopyButton text={report.markdown} label="复制 MD" />}

              <button
                type="button"
                disabled={!report?.markdown}
                onClick={handleDownloadMd}
                className={`h-8 min-w-[92px] px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>下载 .md</span>
              </button>

              {report?.markdown && (
                <a
                  href={withTokenQuery(`/api/reports/export?format=html&keys=${exportKey}`)}
                  className={`h-8 min-w-[88px] px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                >
                  <FileCode2 className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span>导出 HTML</span>
                </a>
              )}
            </div>
          </div>

          {(staleError || (error && report)) && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">
                {error
                  ? `刷新最新报告失败（当前展示已加载内容）：${error}`
                  : `拉取最新报告失败（当前展示缓存内容）：${staleError}`}
              </span>
            </div>
          )}

          {loading && !report ? (
            <div className="py-20 flex flex-col items-center justify-center gap-2.5 text-xs text-ink-muted">
              <Loader2 className="w-6 h-6 animate-spin text-brand-fg" />
              <span>正在拉取任务报告…</span>
            </div>
          ) : error && !report ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-center text-xs">
              <FileText className="w-8 h-8 text-ink-muted opacity-40" />
              <div className="text-rose-500 max-w-md break-words">{error}</div>
              <button
                type="button"
                onClick={() => void fetchReport(true)}
                className={`h-8 min-w-[84px] px-3 inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
              >
                重试
              </button>
            </div>
          ) : report?.markdown ? (
            effectiveViewMode === 'structured' && parsedReport ? (
              <StructuredReportView parsed={parsedReport} />
            ) : effectiveViewMode === 'raw' ? (
              <pre className="p-4 rounded-xl border border-zinc-800 bg-zinc-950 text-zinc-200 font-mono text-xs leading-6 whitespace-pre-wrap break-words">
                {report.markdown}
              </pre>
            ) : (
              <MarkdownContent content={report.markdown} />
            )
          ) : (
            <div className="py-20 flex flex-col items-center justify-center gap-2 text-xs text-ink-muted">
              <FileText className="w-8 h-8 opacity-40" />
              <span>暂无报告内容</span>
            </div>
          )}
        </div>
      </CredentialPoolBadgeProvider>
    </Drawer>
  );
};

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  FileText,
  Globe,
  Loader2,
  RefreshCw,
  Square,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../api';
import { Modal } from './Modal';
import { BTN_PRIMARY, BTN_SECONDARY, TEXTAREA_CLS } from './ui';
import {
  ACCOUNT_PROVIDER_META,
  ACCOUNT_PROVIDER_ORDER,
  type AccountFormatSource,
  type AccountProviderKey,
} from '../utils/accountPoolFormat';

export interface AccountImportInitialReportKey {
  node_id: string;
  task_id: string;
  node_name?: string;
  task_name?: string;
}

interface PreviewCandidate {
  candidate_id: string;
  provider: AccountProviderKey;
  kind: string;
  label: string;
  username: string;
  email: string;
  account_id: string;
  plan_type: string;
  refresh_token_hint: string;
  has_refresh_token: boolean;
  format_source: AccountFormatSource;
  secret: string;
  note_tag: string;
  already_in_pool: boolean;
  already_archived: boolean;
  sources: Array<{ node_id: string; node_name: string; task_id: string; task_name?: string }>;
}

interface AccountReportImportModalProps {
  open: boolean;
  onClose: () => void;
  initialReportKey?: AccountImportInitialReportKey | null;
  onImported: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

const FORMAT_BADGE_META: Record<AccountFormatSource, { label: string; cls: string }> = {
  json: {
    label: '完整 JSON',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  refresh_token: {
    label: 'Refresh Token',
    cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  },
  access_only: {
    label: '仅 Access Token',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  },
};

export const AccountReportImportModal: React.FC<AccountReportImportModalProps> = ({
  open,
  onClose,
  initialReportKey,
  onImported,
  notify,
}) => {
  const [sourceMode, setSourceMode] = useState<'all_reports' | 'single_report' | 'raw_text'>(
    initialReportKey ? 'single_report' : 'all_reports',
  );
  const [rawText, setRawText] = useState('');
  const [selectedCategories, setSelectedCategories] = useState<Record<AccountProviderKey, boolean>>({
    antigravity: true,
    codex_oauth: true,
    claude_oauth: true,
    gemini_oauth: true,
    other_oauth: true,
  });
  const [includeJson, setIncludeJson] = useState(true);
  const [includeRefreshOnly, setIncludeRefreshOnly] = useState(true);
  const [includeAccessOnly, setIncludeAccessOnly] = useState(false);
  const [restoreIfArchived, setRestoreIfArchived] = useState(false);

  const [scanning, setScanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [scannedReports, setScannedReports] = useState(0);
  const [countsByCategory, setCountsByCategory] = useState<Record<string, number>>({});
  const [candidates, setCandidates] = useState<PreviewCandidate[]>([]);
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (open) {
      setSourceMode(initialReportKey ? 'single_report' : 'all_reports');
    }
  }, [open, initialReportKey]);

  const activeCategories = useMemo(
    () => ACCOUNT_PROVIDER_ORDER.filter((k) => selectedCategories[k]),
    [selectedCategories],
  );

  const runPreview = useCallback(async () => {
    if (sourceMode === 'raw_text' && !rawText.trim()) {
      setCandidates([]);
      setCheckedIds({});
      setScannedReports(0);
      setCountsByCategory({});
      return;
    }
    if (sourceMode === 'single_report' && !initialReportKey) {
      return;
    }
    if (activeCategories.length === 0 || (!includeJson && !includeRefreshOnly && !includeAccessOnly)) {
      setCandidates([]);
      setCheckedIds({});
      return;
    }
    setScanning(true);
    try {
      const payload: Record<string, unknown> = {
        categories: activeCategories,
        include_json: includeJson,
        include_refresh_only: includeRefreshOnly,
        include_access_only: includeAccessOnly,
      };
      if (sourceMode === 'raw_text') {
        payload.raw_text = rawText;
      } else if (sourceMode === 'single_report' && initialReportKey) {
        payload.report_keys = [{ node_id: initialReportKey.node_id, task_id: initialReportKey.task_id }];
      }
      const res = await apiFetch<{
        ok: boolean;
        scanned_reports: number;
        counts_by_category: Record<string, number>;
        candidates: PreviewCandidate[];
      }>('/api/sessions/accounts/import-from-reports/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const list = res.candidates || [];
      setScannedReports(res.scanned_reports || 0);
      setCountsByCategory(res.counts_by_category || {});
      setCandidates(list);
      const nextChecked: Record<string, boolean> = {};
      for (const c of list) {
        if (!c.already_in_pool && (!c.already_archived || restoreIfArchived)) {
          nextChecked[c.candidate_id] = true;
        }
      }
      setCheckedIds(nextChecked);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, [
    sourceMode,
    rawText,
    initialReportKey,
    activeCategories,
    includeJson,
    includeRefreshOnly,
    includeAccessOnly,
    restoreIfArchived,
    notify,
  ]);

  useEffect(() => {
    if (!open || sourceMode === 'raw_text') return;
    void runPreview();
  }, [open, sourceMode, initialReportKey, activeCategories, includeJson, includeRefreshOnly, includeAccessOnly, runPreview]);

  const selectedList = useMemo(
    () => candidates.filter((c) => checkedIds[c.candidate_id]),
    [candidates, checkedIds],
  );

  const handleCommit = async () => {
    if (selectedList.length === 0 || committing) return;
    setCommitting(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        imported: number;
        skipped: number;
        total_accounts: number;
      }>('/api/sessions/accounts/import-from-reports/commit', {
        method: 'POST',
        body: JSON.stringify({
          restore_if_archived: restoreIfArchived,
          items: selectedList.map((c) => ({
            secret: c.secret,
            kind: c.kind,
            provider_group: c.provider,
            label: c.label,
            username: c.username || c.email || c.account_id,
            note: `报告导入 | ${c.note_tag}`,
            sources: c.sources,
          })),
        }),
      });
      notify(
        'success',
        `已导入 ${res.imported} 个账号${res.skipped > 0 ? `，跳过 ${res.skipped} 个` : ''}`,
      );
      await onImported();
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="导入账号"
      subtitle="按来源、分类和格式筛选导入，不自动测活"
      maxWidth="max-w-4xl"
    >
      <div className="space-y-4 text-xs">
        {/* Source selection */}
        <div className="bg-subtle border border-line rounded-lg p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">1. 选择导入来源范围</span>
            <div className="inline-flex rounded-lg border border-line bg-surface p-0.5">
              {initialReportKey && (
                <button
                  type="button"
                  onClick={() => setSourceMode('single_report')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1 ${
                    sourceMode === 'single_report' ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  <FileText className="w-3 h-3" />
                  <span>当前报告 ({initialReportKey.node_name || initialReportKey.node_id} #{initialReportKey.task_id})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setSourceMode('all_reports')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1 ${
                  sourceMode === 'all_reports' ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:text-ink'
                }`}
              >
                <Globe className="w-3 h-3" />
                <span>扫描全库报告</span>
              </button>
              <button
                type="button"
                onClick={() => setSourceMode('raw_text')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1 ${
                  sourceMode === 'raw_text' ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:text-ink'
                }`}
              >
                <Upload className="w-3 h-3" />
                <span>粘贴文本解析</span>
              </button>
            </div>
          </div>

          {sourceMode === 'raw_text' && (
            <div className="space-y-2">
              <textarea
                rows={4}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="粘贴报告、auth.json 或 Refresh Token..."
                className={`${TEXTAREA_CLS} font-mono text-[11px]`}
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void runPreview()}
                  disabled={scanning || !rawText.trim()}
                  className={`px-3 py-1 ${BTN_SECONDARY} inline-flex items-center gap-1`}
                >
                  {scanning ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                  <span>解析粘贴内容</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Category + format options */}
        <div className="bg-subtle border border-line rounded-lg p-3 space-y-3">
          <div>
            <div className="font-semibold text-ink mb-1.5">2. 勾选要导入的账号分类</div>
            <div className="flex flex-wrap gap-1.5">
              {ACCOUNT_PROVIDER_ORDER.map((k) => {
                const meta = ACCOUNT_PROVIDER_META[k];
                const checked = selectedCategories[k];
                const cnt = countsByCategory[k];
                return (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setSelectedCategories((prev) => ({ ...prev, [k]: !prev[k] }))}
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors ${
                      checked
                        ? 'bg-brand-soft/60 border-brand/50 text-brand-fg'
                        : 'bg-surface border-line text-ink-muted hover:text-ink'
                    }`}
                  >
                    {checked ? <CheckSquare className="w-3 h-3" /> : <Square className="w-3 h-3" />}
                    <span>{meta.shortLabel}</span>
                    {cnt !== undefined && (
                      <span className="px-1 py-0.2 rounded bg-surface/80 text-[10px] tabular-nums">{cnt}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-line/70">
            <span className="font-semibold text-ink">3. 凭据形态可选项：</span>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary hover:text-ink">
              <input
                type="checkbox"
                checked={includeJson}
                onChange={(e) => setIncludeJson(e.target.checked)}
                className="rounded border-line"
              />
              <span>完整 JSON 凭据块</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary hover:text-ink">
              <input
                type="checkbox"
                checked={includeRefreshOnly}
                onChange={(e) => setIncludeRefreshOnly(e.target.checked)}
                className="rounded border-line"
              />
              <span>Refresh Token / 正文键值对行</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary hover:text-ink">
              <input
                type="checkbox"
                checked={includeAccessOnly}
                onChange={(e) => setIncludeAccessOnly(e.target.checked)}
                className="rounded border-line"
              />
              <span>仅 Access Token（如孤立 sk-ant-oat01）</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary hover:text-ink ml-auto">
              <input
                type="checkbox"
                checked={restoreIfArchived}
                onChange={(e) => setRestoreIfArchived(e.target.checked)}
                className="rounded border-line"
              />
              <span>恢复曾经归档过的同账号</span>
            </label>
          </div>
        </div>

        {/* Preview list */}
        <div className="border border-line rounded-lg overflow-hidden">
          <div className="bg-subtle px-3 py-2 border-b border-line flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-ink-secondary">
              <span className="font-semibold text-ink">扫描结果预览</span>
              <span>已扫 {scannedReports} 份文本/报告 · 共发现 {candidates.length} 个账号</span>
              {scanning && <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg" />}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void runPreview()}
                disabled={scanning}
                className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary"
              >
                重新扫描
              </button>
              <button
                type="button"
                onClick={() => {
                  const next: Record<string, boolean> = {};
                  for (const c of candidates) {
                    if (!c.already_in_pool && (!c.already_archived || restoreIfArchived)) {
                      next[c.candidate_id] = true;
                    }
                  }
                  setCheckedIds(next);
                }}
                className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary"
              >
                全选新发现
              </button>
              <button
                type="button"
                onClick={() => {
                  const next: Record<string, boolean> = {};
                  for (const c of candidates) next[c.candidate_id] = true;
                  setCheckedIds(next);
                }}
                className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setCheckedIds({})}
                className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary"
              >
                清空
              </button>
            </div>
          </div>

          <div className="max-h-[320px] overflow-y-auto divide-y divide-line/60 bg-surface">
            {candidates.length === 0 ? (
              <div className="py-10 text-center text-ink-muted">
                {scanning ? '扫描中...' : '未发现符合条件的账号'}
              </div>
            ) : (
              candidates.map((c) => {
                const meta = ACCOUNT_PROVIDER_META[c.provider];
                const fmt = FORMAT_BADGE_META[c.format_source];
                const isChecked = Boolean(checkedIds[c.candidate_id]);
                return (
                  <label
                    key={c.candidate_id}
                    className={`flex items-start gap-2.5 px-3 py-2 cursor-pointer hover:bg-subtle/60 ${
                      c.already_in_pool ? 'opacity-70' : ''
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={(e) =>
                        setCheckedIds((prev) => ({ ...prev, [c.candidate_id]: e.target.checked }))
                      }
                      className="mt-1 rounded border-line"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded bg-brand-soft/50 border border-brand/30 text-[10px] font-semibold text-brand-fg">
                          {meta.shortLabel}
                        </span>
                        {c.plan_type && (
                          <span className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                            {c.plan_type}
                          </span>
                        )}
                        <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${fmt.cls}`}>
                          {fmt.label}
                        </span>
                        <span className="font-mono font-medium text-ink">
                          {c.email || c.account_id || c.username || '(未标注邮箱)'}
                        </span>
                        {c.refresh_token_hint && (
                          <span className="font-mono text-[10px] text-ink-muted">{c.refresh_token_hint}</span>
                        )}
                        {c.already_in_pool ? (
                          <span className="ml-auto px-1.5 py-0.5 rounded bg-slate-500/15 text-ink-secondary text-[10px]">
                            已在账号池
                          </span>
                        ) : c.already_archived ? (
                          <span className="ml-auto px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">
                            曾归档
                          </span>
                        ) : (
                          <span className="ml-auto px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                            新发现
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-ink-muted truncate">
                        来源：{c.sources.map((s) => `${s.node_name} #${s.task_id}${s.task_name ? ` (${s.task_name})` : ''}`).join('，')}
                      </div>
                    </div>
                  </label>
                );
              })
            )}
          </div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-line">
          <span className="text-[11px] text-ink-muted">
            已选 {selectedList.length} 个账号（入池后不自动测活）
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className={`px-3 py-1.5 ${BTN_SECONDARY}`}>
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleCommit()}
              disabled={selectedList.length === 0 || committing}
              className={`px-4 py-1.5 ${BTN_PRIMARY} inline-flex items-center gap-1.5 disabled:opacity-50`}
            >
              {committing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>确认导入所选账号 ({selectedList.length})</span>
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
};

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  FileSpreadsheet,
  Loader2,
  MessageSquare,
  RefreshCw,
  Repeat,
  Send,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile } from '../api';
import { AppleEmptyState, AppleStatusDot } from './AppleKit';
import { Modal } from './Modal';
import { BTN_GHOST, BTN_PRIMARY, BTN_SECONDARY, BTN_TINTED, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from './ui';
import type {
  ClusterTaskCategoryItem,
  LLMTemplatePublic,
  NavTab,
  NodeIdleStatus,
  NodePublic,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from '../types';

export interface SimpleDispatchPanelProps {
  isActive?: boolean;
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates?: LLMTemplatePublic[];
  clusterCategories?: ClusterTaskCategoryItem[];
  onRefreshCategories?: () => void;
  loadingCategories?: boolean;
  preselectedTemplateId?: string | null;
  onClearPreselectedTemplate?: () => void;
  onNavigate?: (tab: NavTab) => void;
  onOpenTemplatesDrawer?: () => void;
  onSwitchToQueueTab?: () => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface DispatchedItemResult {
  node_id: string;
  node_name: string;
  remote_task_id: string;
  task_name: string;
  file_name: string;
  scopes_count: number;
}

function stripExt(fileName: string): string {
  return (fileName || '').replace(/\.[^.]+$/, '') || fileName;
}

/** Shortcuts-style step marker: quiet numeral, accent check when complete. */
function StepBadge({ step, done = false }: { step: number; done?: boolean }) {
  return (
    <span
      aria-label={done ? `步骤 ${step}（已完成）` : `步骤 ${step}`}
      className={`w-[22px] h-[22px] rounded-full text-[11.5px] font-semibold inline-flex items-center justify-center shrink-0 tabular-nums transition-colors duration-200 ${
        done ? 'bg-brand text-white' : 'bg-fill-3 text-ink-secondary'
      }`}
    >
      {done ? <Check className="w-3.5 h-3.5" strokeWidth={3} /> : step}
    </span>
  );
}

export const SimpleDispatchPanel: React.FC<SimpleDispatchPanelProps> = ({
  isActive = true,
  nodes,
  taskTemplates,
  preselectedTemplateId,
  onClearPreselectedTemplate,
  onNavigate,
  onOpenTemplatesDrawer,
  onSwitchToQueueTab,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [tweakOpen, setTweakOpen] = useState(false);
  const [taskName, setTaskName] = useState('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [category, setCategory] = useState('');
  const [description, setDescription] = useState('按挂载的资产清单开展目标核查与凭据验证。');
  const [goal, setGoal] = useState('核查附件清单中的目标端点，提取有效验证证据并输出汇总。');

  // Local attachment mounting state
  const [localAttachment, setLocalAttachment] = useState<TemplateAttachmentRecord | null>(null);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Per-node S{N}-<title> naming rule switch (persisted locally, default ON)
  const [useSeqRule, setUseSeqRule] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('artex_dispatch_use_seq_rule') !== '0';
    } catch {
      return true;
    }
  });

  const updateUseSeqRule = (next: boolean) => {
    setUseSeqRule(next);
    try {
      window.localStorage.setItem('artex_dispatch_use_seq_rule', next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  };

  // Idle nodes state
  const [nodeStatuses, setNodeStatuses] = useState<NodeIdleStatus[]>([]);
  const [probingIdle, setProbingIdle] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState('');

  // Save-as-template modal
  const [saveTplModalOpen, setSaveTplModalOpen] = useState(false);
  const [newTplName, setNewTplName] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [lastResults, setLastResults] = useState<DispatchedItemResult[]>([]);

  const applyTemplate = useCallback((tpl: TaskTemplateRecord | undefined) => {
    if (!tpl) {
      setSelectedTemplateId('');
      setTweakOpen(true);
      return;
    }
    setSelectedTemplateId(tpl.id);
    setDescription(tpl.description || '');
    setGoal(tpl.goal || '');
    setCategory(tpl.category || '');
    setTweakOpen(false);
    setNameManuallyEdited(false);
  }, []);

  const loadDispatchContext = useCallback(async (): Promise<NodeIdleStatus[]> => {
    setProbingIdle(true);
    try {
      const idleRes = await apiFetch<{ nodes: NodeIdleStatus[] }>('/api/dispatch/idle-status', {
        method: 'POST',
        body: JSON.stringify({ paused_as_idle: false }),
      });
      const freshNodes = idleRes.nodes || [];
      setNodeStatuses(freshNodes);
      return freshNodes;
    } catch {
      return [];
    } finally {
      setProbingIdle(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void loadDispatchContext();
  }, [isActive, loadDispatchContext]);

  const didAutoSelectTplRef = useRef(false);

  useEffect(() => {
    if (preselectedTemplateId) {
      const hit = taskTemplates.find((t) => t.id === preselectedTemplateId);
      if (hit) {
        didAutoSelectTplRef.current = true;
        applyTemplate(hit);
      }
      onClearPreselectedTemplate?.();
      return;
    }
    if (!didAutoSelectTplRef.current && !selectedTemplateId && taskTemplates.length > 0) {
      didAutoSelectTplRef.current = true;
      applyTemplate(taskTemplates[0]);
    }
  }, [preselectedTemplateId, onClearPreselectedTemplate, taskTemplates, selectedTemplateId, applyTemplate]);

  useEffect(() => {
    if (selectedTemplateId && taskTemplates.length > 0 && !taskTemplates.some((t) => t.id === selectedTemplateId)) {
      applyTemplate(taskTemplates[0]);
    }
  }, [selectedTemplateId, taskTemplates, applyTemplate]);

  const activeTemplate = useMemo(
    () => (selectedTemplateId ? taskTemplates.find((t) => t.id === selectedTemplateId) || null : null),
    [selectedTemplateId, taskTemplates],
  );

  const isTemplateTweaked = useMemo(() => {
    if (!activeTemplate) return false;
    return (
      category.trim() !== (activeTemplate.category || '').trim() ||
      description.trim() !== (activeTemplate.description || '').trim() ||
      goal.trim() !== (activeTemplate.goal || '').trim()
    );
  }, [activeTemplate, category, description, goal]);

  const goalSummaryLine = useMemo(() => {
    const firstLine = (goal || description || '').split('\n').map((s) => s.trim()).find(Boolean);
    return firstLine || '已载入模板默认描述与评估目标';
  }, [goal, description]);

  const activeFileName = localAttachment?.original_name || '';

  useEffect(() => {
    if (nameManuallyEdited) return;
    if (activeFileName) {
      setTaskName(stripExt(activeFileName));
    } else {
      setTaskName('');
    }
  }, [activeFileName, nameManuallyEdited]);

  const idleNodes = useMemo(
    () => nodeStatuses.filter((s) => s.is_idle && s.running_count === 0 && s.queued_count === 0 && !s.in_flight),
    [nodeStatuses],
  );

  useEffect(() => {
    if (targetNodeId && nodeStatuses.length > 0 && !idleNodes.some((n) => n.node_id === targetNodeId)) {
      setTargetNodeId(idleNodes[0]?.node_id || '');
    }
  }, [targetNodeId, nodeStatuses.length, idleNodes]);

  const previewNode = useMemo(() => {
    if (targetNodeId) return idleNodes.find((n) => n.node_id === targetNodeId) || null;
    return idleNodes[0] || null;
  }, [idleNodes, targetNodeId]);

  const previewFinalTitle = useMemo(() => {
    const base = (taskName.trim() || (activeFileName ? stripExt(activeFileName) : '任务名称')).trim();
    if (!useSeqRule) return base;
    if (/^[sS]\d+(?:[-_\s:：.·]|$)/.test(base)) return base;
    const seq = previewNode?.next_seq || 1;
    return `S${seq}-${base}`;
  }, [taskName, activeFileName, useSeqRule, previewNode]);

  const handleUploadLocal = async (file: File | undefined) => {
    if (!file) return;
    setUploadingLocal(true);
    try {
      const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
        '/api/attachments/upload',
        file,
      );
      setLocalAttachment(res.attachment);
      setNameManuallyEdited(false);
      notify('success', `已挂载本地清单「${res.attachment.original_name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingLocal(false);
    }
  };

  const handleFire = async () => {
    if (!localAttachment) {
      notify('error', '请先上传一份本地资产清单（.xlsx / .csv / .txt）');
      return;
    }
    if (idleNodes.length === 0) {
      notify('error', '当前暂无空闲节点；可切到「队列循环」预先入队，待节点空闲后自动补发');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{
        dispatched: DispatchedItemResult[];
      }>('/api/dispatch/fire-stack', {
        method: 'POST',
        body: JSON.stringify({
          attachment_id: localAttachment.id,
          template_id: selectedTemplateId || undefined,
          name: taskName.trim() || undefined,
          description: description.trim(),
          goal: goal.trim(),
          category: category.trim() || undefined,
          node_ids: targetNodeId ? [targetNodeId] : undefined,
          max_count: 1,
          use_seq_rule: useSeqRule,
        }),
      });
      setLastResults(res.dispatched || []);
      setLocalAttachment(null);
      setNameManuallyEdited(false);
      notify(
        'success',
        `已向空闲节点派发 ${res.dispatched.length} 个任务：${res.dispatched
          .map((d) => `${d.task_name} → ${d.node_name}`)
          .join('，')}`,
      );
      const [freshNodes] = await Promise.all([loadDispatchContext(), onRefresh()]);
      if (targetNodeId) {
        const usedIds = new Set((res.dispatched || []).map((d) => d.node_id));
        const nextIdle = freshNodes.find((s) => s.is_idle && s.running_count === 0 && !usedIds.has(s.node_id));
        setTargetNodeId(nextIdle ? nextIdle.node_id : '');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveAsTemplate = async () => {
    if (!newTplName.trim() || !goal.trim()) {
      notify('error', '请填写模板名称与目标');
      return;
    }
    setSavingTpl(true);
    try {
      const res = await apiFetch<{ template: TaskTemplateRecord }>('/api/task-templates', {
        method: 'POST',
        body: JSON.stringify({
          name: newTplName.trim(),
          category: category.trim(),
          description: description.trim(),
          goal: goal.trim(),
        }),
      });
      notify('success', `已另存为模板「${res.template.name}」`);
      setSaveTplModalOpen(false);
      setNewTplName('');
      await onRefresh();
      setSelectedTemplateId(res.template.id);
      setTweakOpen(false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTpl(false);
    }
  };

  const handleOpenTemplates = () => {
    if (onOpenTemplatesDrawer) {
      onOpenTemplatesDrawer();
    } else {
      onNavigate?.('templates');
    }
  };

  const showFullPromptFields = !selectedTemplateId || tweakOpen;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start text-[12.5px]">
      {/* Left column: three opaque step cards */}
      <div className="xl:col-span-8 space-y-4">
        {/* Step 1: 上传本地资产清单 */}
        <div className="apple-card p-5 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <StepBadge step={1} done={Boolean(localAttachment)} />
              <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">上传资产清单</h3>
              <span className="apple-chip">单份直发</span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xlsm,.csv,.tsv,.txt"
                className="hidden"
                onChange={(e) => {
                  const fl = e.currentTarget.files;
                  if (fl && fl.length > 0) {
                    void handleUploadLocal(fl[0]);
                  }
                  e.currentTarget.value = '';
                }}
              />

              <button
                type="button"
                disabled={uploadingLocal}
                onClick={() => fileInputRef.current?.click()}
                className={`h-7 min-w-[116px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span>{uploadingLocal ? '上传中…' : '选择本地清单'}</span>
              </button>

              {onSwitchToQueueTab && (
                <button
                  type="button"
                  onClick={onSwitchToQueueTab}
                  className={`h-7 min-w-[104px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                >
                  <Repeat className="w-3.5 h-3.5 shrink-0" />
                  <span>多文件队列循环</span>
                </button>
              )}
            </div>
          </div>

          {localAttachment ? (
            <div className="flex items-center justify-between gap-2 rounded-[10px] bg-fill-3/60 px-3.5 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <FileSpreadsheet className="w-4 h-4 text-success shrink-0" />
                <span className="font-mono font-semibold text-ink truncate">{localAttachment.original_name}</span>
                <span className="apple-chip shrink-0">已就绪</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setLocalAttachment(null);
                  setNameManuallyEdited(false);
                }}
                className={`h-7 min-w-[72px] px-2 text-[12px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
              >
                <X className="w-3.5 h-3.5 shrink-0" />
                <span>移除</span>
              </button>
            </div>
          ) : (
            <div className="rounded-[10px] bg-fill-3/50">
              <AppleEmptyState
                compact
                icon={FileSpreadsheet}
                title="请上传要派发的资产清单"
                description="支持 .xlsx / .csv / .txt，自动解析域名、URL、IP 与网段写入任务范围。"
                action={
                  <button
                    type="button"
                    disabled={uploadingLocal}
                    onClick={() => fileInputRef.current?.click()}
                    className={`h-7 px-3 text-[12px] inline-flex items-center justify-center whitespace-nowrap ${BTN_TINTED}`}
                  >
                    上传本地清单
                  </button>
                }
              />
            </div>
          )}
        </div>

        {/* Step 2: 任务模板与名称 */}
        <div className="apple-card p-5 space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <StepBadge step={2} done={Boolean(goal.trim())} />
                <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">任务模板与名称</h3>
              </div>
              <div className="flex items-center gap-1.5">
                {(onOpenTemplatesDrawer || onNavigate) && (
                  <button
                    type="button"
                    onClick={handleOpenTemplates}
                    className={`h-7 min-w-[84px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
                    <span>管理模板</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setNewTplName('');
                    setSaveTplModalOpen(true);
                  }}
                  className={`h-7 min-w-[92px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
                >
                  <BookmarkPlus className="w-3.5 h-3.5 shrink-0" />
                  <span>另存为模板</span>
                </button>
              </div>
            </div>

            <select
              value={selectedTemplateId}
              onChange={(e) => {
                const id = e.target.value;
                if (!id) {
                  didAutoSelectTplRef.current = true;
                  setSelectedTemplateId('');
                  setTweakOpen(true);
                  return;
                }
                applyTemplate(taskTemplates.find((t) => t.id === id));
              }}
              className={`${SELECT_CLS} text-[13px]`}
            >
              <option value="">不使用模板（手动填写）</option>
              {taskTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                  {t.category ? ` · [${t.category}]` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-medium text-ink">任务名称</label>
              <label
                className={`h-7 min-w-[124px] px-2.5 inline-flex items-center justify-center gap-1.5 rounded-[8px] text-[12px] font-medium cursor-pointer select-none whitespace-nowrap transition-colors ${
                  useSeqRule
                    ? 'bg-brand-soft text-brand-fg'
                    : 'bg-fill-3 text-ink-secondary hover:text-ink'
                }`}
                title="按节点已有最大 S 编号自动递增（如 S5-名称）"
              >
                <input
                  type="checkbox"
                  checked={useSeqRule}
                  onChange={(e) => updateUseSeqRule(e.target.checked)}
                />
                <span>自动编号 (S&#123;N&#125;-)</span>
              </label>
            </div>
            <input
              value={taskName}
              onChange={(e) => {
                setTaskName(e.target.value);
                setNameManuallyEdited(true);
              }}
              placeholder={activeFileName ? stripExt(activeFileName) : '输入名称，默认取清单文件名'}
              className={`${INPUT_CLS} text-[13px] font-medium`}
            />
            {useSeqRule && (
              <p className="text-[11px] text-ink-muted">
                {previewNode ? (
                  <>
                    标题预览：<span className="font-medium text-ink">{previewNode.node_name}</span> →{' '}
                    <span className="font-mono font-semibold text-brand-fg">{previewFinalTitle}</span>
                  </>
                ) : (
                  <>下发时按目标节点最大 S 编号自动递增命名。</>
                )}
              </p>
            )}
          </div>

          {selectedTemplateId && (
            <div className="rounded-[10px] bg-fill-3/60 pl-3.5 pr-1.5 py-1.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {category.trim() && <span className="apple-chip shrink-0">{category.trim()}</span>}
                <span className="text-ink-secondary truncate">{goalSummaryLine}</span>
                {isTemplateTweaked && (
                  <span className="h-[20px] px-2 inline-flex items-center rounded-[6px] bg-warning-soft text-warning text-[11px] font-semibold shrink-0">
                    已微调
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => setTweakOpen((v) => !v)}
                aria-expanded={tweakOpen}
                className={`h-7 min-w-[116px] px-2.5 text-[12px] font-medium !text-brand-fg inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
              >
                <span>{tweakOpen ? '收起微调' : '微调描述与目标'}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                    tweakOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </div>
          )}

          {showFullPromptFields && (
            <div className="space-y-3 pt-1">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="font-medium text-ink">分类（可选）</label>
                  {activeTemplate && isTemplateTweaked && (
                    <button
                      type="button"
                      onClick={() => applyTemplate(activeTemplate)}
                      className="text-[12px] text-brand-fg hover:opacity-80 whitespace-nowrap"
                    >
                      恢复模板默认
                    </button>
                  )}
                </div>
                <input
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  placeholder="可选"
                  className={`${INPUT_CLS} text-[13px]`}
                />
              </div>

              <div className="space-y-1">
                <label className="font-medium text-ink block">描述</label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="测试对象与背景说明..."
                  className={`${TEXTAREA_CLS} text-[13px] leading-[19px]`}
                />
              </div>

              <div className="space-y-1">
                <label className="font-medium text-ink block">目标</label>
                <textarea
                  rows={3}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="要达成的具体评估目标..."
                  className={`${TEXTAREA_CLS} text-[13px] leading-[19px]`}
                />
              </div>
            </div>
          )}
        </div>

        {/* Step 3: 目标节点与派发 */}
        <div className="apple-card p-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <StepBadge step={3} done={lastResults.length > 0} />
            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink mr-1">目标节点</h3>
            <select
              value={targetNodeId}
              onChange={(e) => setTargetNodeId(e.target.value)}
              className={`${SELECT_CLS} h-9 text-[13px] !w-56`}
            >
              <option value="">自动选择空闲节点 ({idleNodes.length} 台)</option>
              {idleNodes.map((n) => (
                <option key={n.node_id} value={n.node_id}>
                  {n.node_name}（空闲{useSeqRule ? ` · S${n.next_seq || 1}` : ''}）
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            disabled={submitting || idleNodes.length === 0 || !localAttachment}
            onClick={() => void handleFire()}
            className={`min-w-[148px] h-9 px-4 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_PRIMARY}`}
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <Send className="w-4 h-4 shrink-0" />
            )}
            <span>{submitting ? '派发中…' : '立即派发'}</span>
          </button>
        </div>
      </div>

      {/* Right Column: Queue Loop Tip + Idle Machine Matrix + Last Dispatched */}
      <div className="xl:col-span-4 space-y-4">
        {onSwitchToQueueTab && (
          <div className="apple-card p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">多文件满载循环</h3>
              <button
                type="button"
                onClick={onSwitchToQueueTab}
                className={`h-7 px-2.5 text-[12px] inline-flex items-center gap-1 whitespace-nowrap ${BTN_TINTED}`}
              >
                <Repeat className="w-3.5 h-3.5 shrink-0" />
                <span>切到队列循环</span>
              </button>
            </div>
            <p className="text-[12px] leading-[18px] text-ink-muted">
              需要一次上传多份资产清单（最多 100 份）并在机器跑完空闲时自动补发下一份？请使用「队列循环」，严格只发空闲机器，绝不重发给运行中节点。
            </p>
          </div>
        )}

        {/* Live Idle Nodes Card */}
        <div className="apple-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink tabular-nums">
              节点状态 <span className="text-[12.5px] font-normal text-ink-muted">{idleNodes.length}/{nodes.length} 空闲</span>
            </h3>
            <button
              type="button"
              disabled={probingIdle}
              onClick={() => void loadDispatchContext()}
              className={`w-7 h-7 inline-flex items-center justify-center shrink-0 !rounded-full ${BTN_GHOST}`}
              title="刷新节点空闲状态"
              aria-label="刷新节点空闲状态"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingIdle ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="divide-y divide-separator rounded-[10px] bg-fill-3/40 overflow-hidden">
            {nodeStatuses.length === 0 ? (
              <div className="p-5 text-center text-[12px] text-ink-muted">暂无在线节点数据</div>
            ) : (
              nodeStatuses.map((ns) => {
                const trulyIdle = ns.is_idle && ns.running_count === 0 && ns.queued_count === 0 && !ns.in_flight;
                return (
                  <div key={ns.node_id} className="px-3 min-h-[44px] py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-ink truncate">{ns.node_name}</div>
                      <div className="text-[11.5px] text-ink-muted tabular-nums truncate">
                        {!ns.reachable
                          ? `离线：${ns.error || '不可达'}`
                          : trulyIdle
                            ? `空闲 · 下一编号 S${ns.next_seq || 1}`
                            : `运行 ${ns.running_count} · 排队 ${ns.queued_count}`}
                      </div>
                    </div>
                    <span className="w-[52px] inline-flex items-center justify-end gap-1.5 text-[12px] whitespace-nowrap shrink-0">
                      <AppleStatusDot tone={!ns.reachable ? 'error' : trulyIdle ? 'ok' : 'busy'} />
                      <span className={!ns.reachable ? 'text-danger' : trulyIdle ? 'text-success font-medium' : 'text-ink-muted'}>
                        {!ns.reachable ? '离线' : trulyIdle ? '空闲' : '忙碌'}
                      </span>
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Last Dispatched Result */}
        {lastResults.length > 0 && (
          <div className="apple-card p-4 space-y-2.5 apple-pop-in">
            <div className="flex items-center gap-1.5 text-[13px] text-success font-semibold">
              <CheckCircle2 className="w-4 h-4 shrink-0" /> 本次派发完成
            </div>
            {lastResults.map((r) => (
              <div
                key={`${r.node_id}:${r.remote_task_id}`}
                className="flex items-center justify-between gap-2 rounded-[10px] bg-fill-3/50 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-ink truncate">{r.task_name}</div>
                  <div className="text-[11.5px] text-ink-muted truncate tabular-nums">
                    {r.node_name} · {r.file_name} ({r.scopes_count} 目标)
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenSession(r.node_id, r.remote_task_id)}
                  className={`h-7 min-w-[76px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_TINTED}`}
                >
                  <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                  <span>看会话</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Save As Template Modal */}
      <Modal
        open={saveTplModalOpen}
        onClose={() => setSaveTplModalOpen(false)}
        maxWidth="max-w-md"
        title="另存为模板"
      >
        <div className="space-y-3 text-[12.5px]">
          <div className="space-y-1.5">
            <label className="text-[12px] font-medium text-ink-muted">新模板名称 *</label>
            <input
              value={newTplName}
              onChange={(e) => setNewTplName(e.target.value)}
              placeholder="例如：标准资产专项核查"
              className={`${INPUT_CLS} text-[13px]`}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
            <button
              type="button"
              onClick={() => setSaveTplModalOpen(false)}
              className={`h-8 min-w-[72px] px-3 text-[13px] inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={savingTpl}
              onClick={() => void handleSaveAsTemplate()}
              className={`h-8 min-w-[88px] px-3 text-[13px] inline-flex items-center justify-center whitespace-nowrap ${BTN_PRIMARY}`}
            >
              {savingTpl ? '保存中…' : '保存模板'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

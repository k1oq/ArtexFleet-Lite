import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FileText,
  History,
  Layers,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { AppleSegmented } from '../components/AppleKit';
import { Drawer } from '../components/Drawer';
import { FileDispatchPanel } from '../components/FileDispatchPanel';
import { Modal } from '../components/Modal';
import { SimpleDispatchPanel } from '../components/SimpleDispatchPanel';
import { StatusBadge } from '../components/StatusBadge';
import {
  draftToTemplatePayload,
  emptyTemplateDraft,
  SCOPE_MODE_OPTIONS,
  TaskTemplateEditor,
  templateToDraft,
  type TaskTemplateDraft,
} from '../components/TaskTemplateEditor';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { STARTER_TASK_TEMPLATES, validateGoalGate } from '../taskTemplates';
import { TaskTemplatesPage } from './TaskTemplatesPage';
import type {
  ClusterTaskCategoryItem,
  DispatchGroupInput,
  DispatchPreview,
  DispatchRecord,
  DispatchStrategy,
  FleetUiMode,
  JobRecord,
  LLMTemplatePublic,
  NavTab,
  NodePublic,
  TaskTemplateRecord,
} from '../types';

export interface DispatchPageProps {
  isActive?: boolean;
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates: LLMTemplatePublic[];
  uiMode?: FleetUiMode;
  initialSubTab?: 'queue' | 'task';
  openTemplatesSignal?: number;
  onConsumeTemplatesSignal?: () => void;
  onTemplatesDrawerClose?: () => void;
  onSubTabChange?: (subTab: 'queue' | 'task') => void;
  onJobStarted?: (jobId: string) => void;
  preselectedTemplateId: string | null;
  onClearPreselectedTemplate: () => void;
  onNavigate: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface DispatchGroupUI {
  uid: string;
  label: string;
  template_id: string;
  template_name: string;
  targets_text: string;
  node_ids: string[];
  tag_filter: string;
  strategy: DispatchStrategy;
  draft: TaskTemplateDraft;
  advancedOpen: boolean;
  collapsed: boolean;
}

function createUid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createGroupFromTemplate(index: number, tpl: TaskTemplateRecord | null): DispatchGroupUI {
  const letter = String.fromCharCode(65 + (index % 26));
  if (tpl) {
    return {
      uid: createUid(),
      label: `分组 ${letter} · ${tpl.name}`,
      template_id: tpl.id,
      template_name: tpl.name,
      targets_text: '',
      node_ids: [],
      tag_filter: '',
      strategy: 'least_busy',
      draft: templateToDraft(tpl),
      advancedOpen: false,
      collapsed: false,
    };
  }
  const starter = STARTER_TASK_TEMPLATES[0];
  return {
    uid: createUid(),
    label: `分组 ${letter}`,
    template_id: '',
    template_name: '',
    targets_text: '',
    node_ids: [],
    tag_filter: '',
    strategy: 'least_busy',
    draft: {
      ...emptyTemplateDraft(),
      category: starter.category,
      name_template: '{target}',
      description: starter.description,
      goal: starter.goal,
      llm_rotate: true,
    },
    advancedOpen: false,
    collapsed: false,
  };
}

export const DispatchPage: React.FC<DispatchPageProps> = ({
  isActive = true,
  nodes,
  taskTemplates,
  llmTemplates,
  initialSubTab,
  openTemplatesSignal,
  onConsumeTemplatesSignal,
  onTemplatesDrawerClose,
  onSubTabChange,
  onJobStarted,
  preselectedTemplateId,
  onClearPreselectedTemplate,
  onNavigate,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const [subTab, setSubTab] = useState<'queue' | 'task'>(() => initialSubTab ?? 'queue');

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  const handleSelectSubTab = useCallback(
    (next: 'queue' | 'task') => {
      setSubTab(next);
      onSubTabChange?.(next);
    },
    [onSubTabChange],
  );

  // Drawers state (consume openTemplatesSignal strictly inside useEffect with component-local ref)
  const [templatesDrawerOpen, setTemplatesDrawerOpen] = useState(false);
  const lastHandledTemplatesSignalRef = useRef(0);

  const templatesDirtyRef = useRef(false);
  const templatesSavingRef = useRef(false);

  useEffect(() => {
    if (!openTemplatesSignal || openTemplatesSignal <= 0) {
      lastHandledTemplatesSignalRef.current = 0;
      return;
    }
    if (openTemplatesSignal !== lastHandledTemplatesSignalRef.current) {
      lastHandledTemplatesSignalRef.current = openTemplatesSignal;
      setTemplatesDrawerOpen(true);
      onConsumeTemplatesSignal?.();
    }
  }, [openTemplatesSignal, onConsumeTemplatesSignal]);

  const requestCloseTemplatesDrawer = useCallback(() => {
    if (templatesSavingRef.current) {
      notify('error', '正在保存或处理模板附件，请稍候…');
      return;
    }
    if (
      templatesDirtyRef.current &&
      !window.confirm('当前模板存在未保存的修改，关闭抽屉将丢失草稿，确认关闭？')
    ) {
      return;
    }
    templatesDirtyRef.current = false;
    setTemplatesDrawerOpen(false);
    onTemplatesDrawerClose?.();
  }, [notify, onTemplatesDrawerClose]);

  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [multiGroupDrawerOpen, setMultiGroupDrawerOpen] = useState(false);

  // Handoff when selecting a template inside embedded TaskTemplatesPage drawer
  const [drawerPickedTemplateId, setDrawerPickedTemplateId] = useState<string | null>(null);
  const effectivePreselectedTemplateId = drawerPickedTemplateId ?? preselectedTemplateId;
  const handleClearEffectivePreselected = useCallback(() => {
    if (drawerPickedTemplateId) setDrawerPickedTemplateId(null);
    if (preselectedTemplateId) onClearPreselectedTemplate();
  }, [drawerPickedTemplateId, preselectedTemplateId, onClearPreselectedTemplate]);

  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of readyNodes) for (const t of n.tags) s.add(t);
    return Array.from(s).sort();
  }, [readyNodes]);

  const categories = useMemo(() => {
    const s = new Set<string>();
    for (const t of taskTemplates) {
      if (t.category.trim()) s.add(t.category.trim());
    }
    return Array.from(s).sort();
  }, [taskTemplates]);

  const [clusterCategories, setClusterCategories] = useState<ClusterTaskCategoryItem[]>([]);
  const [loadingCategories, setLoadingCategories] = useState(false);

  const loadClusterCategories = useCallback(async () => {
    setLoadingCategories(true);
    try {
      const res = await apiFetch<{ categories: ClusterTaskCategoryItem[] }>('/api/cluster/task-categories');
      setClusterCategories(res.categories || []);
    } catch {
      // ignore offline node errors
    } finally {
      setLoadingCategories(false);
    }
  }, []);

  useEffect(() => {
    void loadClusterCategories();
  }, [loadClusterCategories]);

  // Multi-group secondary drawer state
  const [groups, setGroups] = useState<DispatchGroupUI[]>(() => [createGroupFromTemplate(0, null)]);
  const [preview, setPreview] = useState<DispatchPreview | null>(null);
  const [dispatchJob, setDispatchJob] = useState<JobRecord | null>(null);
  const [history, setHistory] = useState<DispatchRecord[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const [saveAsModal, setSaveAsModal] = useState<{
    groupUid: string;
    name: string;
    category: string;
    saving: boolean;
  } | null>(null);

  const applyTemplateToGroup = useCallback(
    (uid: string, tplId: string) => {
      const tpl = taskTemplates.find((t) => t.id === tplId) || null;
      setGroups((prev) =>
        prev.map((g, idx) => {
          if (g.uid !== uid) return g;
          if (!tpl) {
            return {
              ...g,
              template_id: '',
              template_name: '',
              label: `分组 ${String.fromCharCode(65 + (idx % 26))}`,
            };
          }
          return {
            ...g,
            template_id: tpl.id,
            template_name: tpl.name,
            label: `分组 ${String.fromCharCode(65 + (idx % 26))} · ${tpl.name}`,
            draft: templateToDraft(tpl),
          };
        }),
      );
    },
    [taskTemplates],
  );

  const loadHistory = useCallback(async () => {
    try {
      const res = await apiFetch<{ records: DispatchRecord[] }>('/api/dispatch/history?limit=80');
      setHistory(res.records || []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Keep multi-group job SSE strictly bound to drawer open + active running job
  useEffect(() => {
    if (!multiGroupDrawerOpen || !dispatchJob?.id || dispatchJob.status !== 'running') return;
    let active = true;
    let closeStream: (() => void) | null = null;
    closeStream = openJobStream(dispatchJob.id, (ev) => {
      if (!active) return;
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setDispatchJob(ev.job);
        if (ev.job.status !== 'running') {
          active = false;
          closeStream?.();
          void loadHistory();
          void onRefresh();
        }
      } else if (ev.type === 'node') {
        setDispatchJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)),
              }
            : prev,
        );
      } else if (ev.type === 'log') {
        setDispatchJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) =>
                  n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
                ),
              }
            : prev,
        );
      }
    });
    return () => {
      active = false;
      closeStream?.();
    };
  }, [multiGroupDrawerOpen, dispatchJob?.id, dispatchJob?.status, loadHistory, onRefresh]);

  const countGroupTargets = (text: string): number =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')).length;

  const totalParsedTargets = useMemo(
    () => groups.reduce((acc, g) => acc + countGroupTargets(g.targets_text), 0),
    [groups],
  );

  const nodeUsageCount = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of groups) {
      const ids = g.node_ids.length > 0 ? g.node_ids : readyNodes.map((n) => n.id);
      for (const id of ids) map.set(id, (map.get(id) ?? 0) + 1);
    }
    return map;
  }, [groups, readyNodes]);

  const buildPayload = () => {
    const groupPayloads: DispatchGroupInput[] = groups.map((g) => ({
      id: g.uid,
      label: g.label,
      template_id: g.template_id || undefined,
      template_name: g.template_name || undefined,
      targets_text: g.targets_text,
      node_ids: g.node_ids.length > 0 ? g.node_ids : undefined,
      tag_filter: g.tag_filter || undefined,
      strategy: g.strategy,
      name_template: g.draft.name_template,
      category: g.draft.category,
      description_template: g.draft.description,
      goal_template: g.draft.goal,
      intercept_rules: g.draft.intercept_rules.filter((r) => r.pattern.trim() !== ''),
      credentials: g.draft.credentials.filter((c) => c.domain.trim() && c.username.trim()),
      source_task_ids: g.draft.linked_task_hint
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      attachment_ids: g.draft.attachments.map((a) => a.id),
      llm_template_ids: g.draft.llm_template_ids,
      auto_sync_missing_llm: true,
      scope_mode: g.draft.scope_mode,
      timeout_seconds: Number(g.draft.timeout_seconds) || 0,
      plan_heartbeat_seconds: Math.max(600, Number(g.draft.plan_heartbeat_seconds) || 600),
      target_gate: (g.draft.target_gate_mode || 'off') !== 'off',
      target_gate_mode: g.draft.target_gate_mode || 'off',
      seed_first_intent: g.draft.seed_first_intent,
      llm_rotate: g.draft.llm_rotate,
      coverage_enabled: g.draft.coverage_enabled,
    }));

    return {
      targets_text: groups[0]?.targets_text || '',
      strategy: groups[0]?.strategy || 'least_busy',
      description_template: groups[0]?.draft.description || '',
      goal_template: groups[0]?.draft.goal || '',
      scope_mode: groups[0]?.draft.scope_mode || 'auto',
      groups: groupPayloads,
    };
  };

  const handlePreview = async () => {
    if (totalParsedTargets === 0) {
      notify('error', '请至少在一个分组中输入目标');
      return;
    }
    try {
      const res = await apiFetch<DispatchPreview>('/api/dispatch/preview', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setPreview(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDispatch = async () => {
    if (totalParsedTargets === 0) {
      notify('error', '请至少在一个分组中输入目标');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/dispatch', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setDispatchJob(res.job);
      notify('success', `已启动多组并发下发（${groups.length} 组 · 涉及 ${res.job.total_nodes} 台节点）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const updateGroup = (uid: string, patch: Partial<DispatchGroupUI>) => {
    setGroups((prev) => prev.map((g) => (g.uid === uid ? { ...g, ...patch } : g)));
  };

  const addGroup = () => {
    setGroups((prev) => [...prev, createGroupFromTemplate(prev.length, null)]);
  };

  const cloneGroup = (g: DispatchGroupUI) => {
    setGroups((prev) => [
      ...prev,
      {
        ...g,
        uid: createUid(),
        label: `${g.label} (副本)`,
      },
    ]);
  };

  const removeGroup = (uid: string) => {
    if (groups.length <= 1) return;
    setGroups((prev) => prev.filter((g) => g.uid !== uid));
  };

  const handleSaveAsTemplate = async () => {
    if (!saveAsModal || !saveAsModal.name.trim()) {
      notify('error', '请输入新模板名称');
      return;
    }
    const grp = groups.find((g) => g.uid === saveAsModal.groupUid);
    if (!grp) return;
    if (!grp.draft.goal.trim()) {
      notify('error', '目标不能为空');
      return;
    }
    setSaveAsModal((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      const res = await apiFetch<{ template: TaskTemplateRecord }>('/api/task-templates', {
        method: 'POST',
        body: JSON.stringify({
          ...draftToTemplatePayload(grp.draft),
          name: saveAsModal.name.trim(),
          category: saveAsModal.category.trim(),
        }),
      });
      notify('success', `已保存为模板「${res.template.name}」`);
      updateGroup(grp.uid, {
        template_id: res.template.id,
        template_name: res.template.name,
      });
      setSaveAsModal(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      setSaveAsModal((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Single-Line Fixed Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Left: Apple-style Segmented Control (队列循环 | 单次派发) */}
        <AppleSegmented
          value={subTab}
          onChange={handleSelectSubTab}
          ariaLabel="派发模式切换"
          options={[
            { value: 'queue', label: '队列循环' },
            { value: 'task', label: '单次派发' },
          ]}
        />

        {/* Right: Fixed-height h-8, fixed min-width buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setMultiGroupDrawerOpen(true)}
            className="h-8 min-w-[84px] px-2.5 text-xs text-ink-secondary hover:text-ink hover:bg-subtle rounded-lg border border-transparent hover:border-line inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition-colors"
            title="按 URL / IP 列表多组并发编排下发"
          >
            <Layers className="w-3.5 h-3.5 shrink-0" />
            <span>多组目标</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void loadHistory();
              setHistoryDrawerOpen(true);
            }}
            className={`h-8 min-w-[92px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
          >
            <History className="w-3.5 h-3.5 shrink-0" />
            <span>派发记录</span>
          </button>

          <button
            type="button"
            onClick={() => setTemplatesDrawerOpen(true)}
            className={`h-8 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
          >
            <FileText className="w-3.5 h-3.5 text-brand-fg shrink-0" />
            <span>管理模板</span>
          </button>
        </div>
      </div>

      {/* Main Content */}
      {subTab === 'queue' ? (
        <FileDispatchPanel
          nodes={nodes}
          taskTemplates={taskTemplates}
          llmTemplates={llmTemplates}
          clusterCategories={clusterCategories}
          onRefreshCategories={() => void loadClusterCategories()}
          loadingCategories={loadingCategories}
          preselectedTemplateId={effectivePreselectedTemplateId}
          onClearPreselectedTemplate={handleClearEffectivePreselected}
          onOpenTemplatesDrawer={() => setTemplatesDrawerOpen(true)}
          onNavigate={onNavigate}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          notify={notify}
        />
      ) : (
        <SimpleDispatchPanel
          isActive={isActive && subTab === 'task'}
          nodes={nodes}
          taskTemplates={taskTemplates}
          llmTemplates={llmTemplates}
          clusterCategories={clusterCategories}
          onRefreshCategories={() => void loadClusterCategories()}
          loadingCategories={loadingCategories}
          preselectedTemplateId={effectivePreselectedTemplateId}
          onClearPreselectedTemplate={handleClearEffectivePreselected}
          onNavigate={onNavigate}
          onOpenTemplatesDrawer={() => setTemplatesDrawerOpen(true)}
          onSwitchToQueueTab={() => handleSelectSubTab('queue')}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          notify={notify}
        />
      )}

      {/* Drawer 1: 管理模板 (TaskTemplatesPage embedded) */}
      <Drawer
        open={templatesDrawerOpen}
        onClose={requestCloseTemplatesDrawer}
        title="管理模板"
        subtitle="创建、编辑或导入导出任务模板"
        maxWidth="max-w-5xl"
      >
        <TaskTemplatesPage
          embedded
          templates={taskTemplates}
          llmTemplates={llmTemplates}
          nodes={nodes}
          onRefresh={onRefresh}
          onDirtyChange={(dirty) => {
            templatesDirtyRef.current = dirty;
          }}
          onSavingChange={(saving) => {
            templatesSavingRef.current = saving;
          }}
          onNavigate={(nextTab) => {
            templatesDirtyRef.current = false;
            setTemplatesDrawerOpen(false);
            onTemplatesDrawerClose?.();
            onNavigate(nextTab);
          }}
          onDispatchWithTemplate={(tplId) => {
            templatesDirtyRef.current = false;
            setDrawerPickedTemplateId(tplId);
            setTemplatesDrawerOpen(false);
            onTemplatesDrawerClose?.();
          }}
          onJobStarted={(jobId) => {
            if (templatesDirtyRef.current && !window.confirm('当前模板存在未保存的修改，跳转将丢失草稿，确认继续？')) {
              return;
            }
            templatesDirtyRef.current = false;
            setTemplatesDrawerOpen(false);
            onTemplatesDrawerClose?.();
            onJobStarted?.(jobId);
          }}
          notify={notify}
        />
      </Drawer>

      {/* Drawer 2: 派发记录 */}
      <Drawer
        open={historyDrawerOpen}
        onClose={() => setHistoryDrawerOpen(false)}
        title="派发记录"
        subtitle={`最近 ${history.length} 条记录`}
        maxWidth="max-w-3xl"
        headerExtra={
          <button
            type="button"
            onClick={() => void loadHistory()}
            className={`h-8 min-w-[72px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
          >
            <RefreshCw className="w-3.5 h-3.5 shrink-0" /> 刷新
          </button>
        }
      >
        <div className="border border-line rounded-xl overflow-hidden">
          <table className="w-full text-xs text-left">
            <thead className="bg-subtle text-ink-muted border-b border-line">
              <tr>
                <th className="p-2.5">时间</th>
                <th className="p-2.5">分组 / 模板</th>
                <th className="p-2.5">节点</th>
                <th className="p-2.5">目标</th>
                <th className="p-2.5">远端任务</th>
                <th className="p-2.5">结果</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {history.map((h) => (
                <tr key={h.id} className="hover:bg-subtle/50">
                  <td className="p-2.5 text-ink-muted whitespace-nowrap tabular-nums">
                    {new Date(h.created_at).toLocaleString()}
                  </td>
                  <td className="p-2.5 text-ink-secondary">{h.group_label || h.template_name || '—'}</td>
                  <td className="p-2.5 font-medium text-brand-fg whitespace-nowrap">{h.node_name}</td>
                  <td className="p-2.5 font-mono text-ink max-w-[180px] truncate">{h.target}</td>
                  <td className="p-2.5 font-mono text-ink-secondary whitespace-nowrap">
                    {h.remote_task_id ? (
                      <button
                        type="button"
                        onClick={() => {
                          setHistoryDrawerOpen(false);
                          onOpenSession(h.node_id, h.remote_task_id);
                        }}
                        className="text-brand-fg hover:underline inline-flex items-center gap-1"
                      >
                        #{h.remote_task_id} <MessageSquare className="w-3 h-3 shrink-0" />
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="p-2.5 whitespace-nowrap">
                    {h.status === 'success' ? (
                      <StatusBadge status="success" label="成功" />
                    ) : (
                      <span className="text-rose-500" title={h.error}>
                        失败: {h.error}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {history.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-10 text-center text-ink-muted">
                    暂无派发记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Drawer>

      {/* Drawer 3: 多组目标编排（次级收纳抽屉，保留完整多组 URL/IP 下发能力） */}
      <Drawer
        open={multiGroupDrawerOpen}
        onClose={() => {
          if (submitting) {
            notify('error', '正在发起并发下发，请稍候…');
            return;
          }
          setMultiGroupDrawerOpen(false);
        }}
        title="多组目标编排"
        subtitle="按 URL / IP / 网段列表多组并发分配至节点"
        maxWidth="max-w-5xl"
        headerExtra={
          <div className="flex items-center gap-2">
            {groups.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  const allCollapsed = groups.every((g) => g.collapsed);
                  setGroups((prev) => prev.map((g) => ({ ...g, collapsed: !allCollapsed })));
                }}
                className={`h-8 min-w-[84px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
              >
                {groups.every((g) => g.collapsed) ? '全部展开' : '全部折叠'}
              </button>
            )}
            <button
              type="button"
              onClick={addGroup}
              className={`h-8 min-w-[92px] px-3 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5 shrink-0" /> 添加分组
            </button>
          </div>
        }
      >
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Left: Dispatch Group Cards */}
          <div className="xl:col-span-8 space-y-4">
            {groups.map((grp, idx) => {
              const count = countGroupTargets(grp.targets_text);
              const firstTarget =
                grp.targets_text
                  .split('\n')
                  .map((l) => l.trim())
                  .find((l) => l && !l.startsWith('#'))
                  ?.split('|')[0]
                  ?.trim() || 'https://example.com';
              const expandedGoal = grp.draft.goal.replace(/\{target\}/g, firstTarget);
              const gate = validateGoalGate(expandedGoal);

              return (
                <div key={grp.uid} className="bg-surface border border-line rounded-xl p-4 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-line">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-6 h-6 rounded-md bg-subtle border border-line text-xs font-mono font-semibold text-ink flex items-center justify-center shrink-0">
                        {idx + 1}
                      </span>
                      <input
                        value={grp.label}
                        onChange={(e) => updateGroup(grp.uid, { label: e.target.value })}
                        className="text-sm font-semibold text-ink bg-transparent border-b border-transparent hover:border-line focus:border-brand focus:outline-none px-1 py-0.5 min-w-[150px]"
                      />
                      {count > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-brand-soft text-brand-fg text-[11px] font-medium tabular-nums whitespace-nowrap">
                          {count} 目标
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => updateGroup(grp.uid, { collapsed: !grp.collapsed })}
                        className={`h-7 min-w-[64px] px-2 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        {grp.collapsed ? (
                          <ChevronRight className="w-3 h-3 shrink-0" />
                        ) : (
                          <ChevronDown className="w-3 h-3 shrink-0" />
                        )}
                        {grp.collapsed ? '展开' : '折叠'}
                      </button>
                      <button
                        type="button"
                        onClick={() => cloneGroup(grp)}
                        className={`h-7 min-w-[64px] px-2 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        <Copy className="w-3 h-3 shrink-0" /> 复制
                      </button>
                      {groups.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeGroup(grp.uid)}
                          className="h-7 min-w-[64px] px-2 rounded-lg border border-line bg-subtle hover:bg-rose-500/10 hover:text-rose-500 text-xs text-ink-muted inline-flex items-center justify-center gap-1 whitespace-nowrap"
                        >
                          <Trash2 className="w-3 h-3 shrink-0" /> 移除
                        </button>
                      )}
                    </div>
                  </div>

                  {grp.collapsed ? (
                    <div
                      onClick={() => updateGroup(grp.uid, { collapsed: false })}
                      className="cursor-pointer rounded-lg bg-subtle/60 border border-line px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 hover:border-line-strong"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-ink-secondary tabular-nums">
                        <span>
                          模板: <strong className="text-ink">{grp.template_name || '自定义'}</strong>
                        </span>
                        <span>
                          · 节点: {grp.node_ids.length > 0 ? `${grp.node_ids.length} 台` : `自动(${readyNodes.length})`}
                        </span>
                        <span>· 目标: {count}</span>
                      </div>
                      <span className={gate.pass ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
                        {gate.pass ? '目标已就绪' : '目标说明偏短'}
                      </span>
                    </div>
                  ) : (
                    <>
                      {/* Template Picker */}
                      <div className="bg-subtle/50 border border-line rounded-lg p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-ink">任务模板</span>
                          <button
                            type="button"
                            onClick={() =>
                              setSaveAsModal({
                                groupUid: grp.uid,
                                name: grp.template_name ? `${grp.template_name} (新)` : '',
                                category: grp.draft.category,
                                saving: false,
                              })
                            }
                            className="text-brand-fg hover:underline inline-flex items-center gap-1 whitespace-nowrap"
                          >
                            <BookmarkPlus className="w-3.5 h-3.5 shrink-0" /> 另存为模板
                          </button>
                        </div>
                        <select
                          value={grp.template_id}
                          onChange={(e) => applyTemplateToGroup(grp.uid, e.target.value)}
                          className={`${SELECT_CLS} text-xs`}
                        >
                          <option value="">不使用模板（自定义本次分组）</option>
                          {taskTemplates.map((tpl) => (
                            <option key={tpl.id} value={tpl.id}>
                              {tpl.name}
                              {tpl.category ? ` [${tpl.category}]` : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      {/* Nodes & Strategy */}
                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 text-xs">
                        <div className="lg:col-span-6 space-y-1.5">
                          <div className="flex items-center justify-between">
                            <span className="text-ink-secondary font-medium tabular-nums">
                              目标节点 (
                              {grp.node_ids.length === 0
                                ? `全部就绪 ${readyNodes.length} 台`
                                : `已选 ${grp.node_ids.length} 台`}
                              )
                            </span>
                            <div className="flex items-center gap-2">
                              {readyNodes.length > 0 && grp.node_ids.length !== readyNodes.length && (
                                <button
                                  type="button"
                                  onClick={() => updateGroup(grp.uid, { node_ids: readyNodes.map((n) => n.id) })}
                                  className="text-brand-fg hover:underline"
                                >
                                  全选
                                </button>
                              )}
                              {grp.node_ids.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => updateGroup(grp.uid, { node_ids: [] })}
                                  className="text-ink-muted hover:text-ink hover:underline"
                                >
                                  自动分配
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto scrollbar-stable p-2 rounded-lg bg-canvas border border-line">
                            {readyNodes.map((n) => {
                              const explicitSelected = grp.node_ids.includes(n.id);
                              const shared = (nodeUsageCount.get(n.id) ?? 0) > 1 && groups.length > 1;
                              return (
                                <button
                                  type="button"
                                  key={n.id}
                                  onClick={() => {
                                    const next = explicitSelected
                                      ? grp.node_ids.filter((id) => id !== n.id)
                                      : [...grp.node_ids, n.id];
                                    updateGroup(grp.uid, { node_ids: next });
                                  }}
                                  title={shared ? '多个分组同时包含此节点' : undefined}
                                  className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
                                    explicitSelected
                                      ? 'bg-primary text-primary-ink border-primary'
                                      : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                                  }`}
                                >
                                  {n.name}
                                </button>
                              );
                            })}
                            {readyNodes.length === 0 && (
                              <span className="text-xs text-ink-muted">暂无就绪节点</span>
                            )}
                          </div>
                        </div>

                        <div className="lg:col-span-6 grid grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">分配策略</label>
                            <select
                              value={grp.strategy}
                              onChange={(e) =>
                                updateGroup(grp.uid, { strategy: e.target.value as DispatchStrategy })
                              }
                              className={`${SELECT_CLS} text-xs`}
                            >
                              <option value="least_busy">空闲优先</option>
                              <option value="round_robin">均匀轮询</option>
                              <option value="by_tag">按标签</option>
                              <option value="broadcast">全节点广播</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">标签筛选</label>
                            <select
                              value={grp.tag_filter}
                              onChange={(e) => updateGroup(grp.uid, { tag_filter: e.target.value })}
                              disabled={grp.strategy !== 'by_tag'}
                              className={`${SELECT_CLS} text-xs`}
                            >
                              <option value="">不限标签</option>
                              {allTags.map((t) => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">分类（可选）</label>
                            <input
                              list="dispatch-categories"
                              value={grp.draft.category}
                              onChange={(e) =>
                                updateGroup(grp.uid, { draft: { ...grp.draft, category: e.target.value } })
                              }
                              placeholder="可选"
                              className={`${INPUT_CLS} text-xs`}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">目标范围识别</label>
                            <select
                              value={grp.draft.scope_mode}
                              onChange={(e) =>
                                updateGroup(grp.uid, {
                                  draft: {
                                    ...grp.draft,
                                    scope_mode: e.target.value as DispatchGroupInput['scope_mode'],
                                  },
                                })
                              }
                              className={`${SELECT_CLS} text-xs`}
                            >
                              {SCOPE_MODE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      </div>

                      {/* Targets textarea + Name Template */}
                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 text-xs">
                        <div className="lg:col-span-8">
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-ink-secondary font-medium">
                              目标清单（每行一个域名 / URL / IP / 网段）*
                            </label>
                            <span className="text-[11px] text-ink-muted">可选 `目标 | 名称`</span>
                          </div>
                          <textarea
                            rows={4}
                            value={grp.targets_text}
                            onChange={(e) => updateGroup(grp.uid, { targets_text: e.target.value })}
                            placeholder={`https://app.example.com\napi.example.org | API专项\n10.10.0.0/24`}
                            className={`${TEXTAREA_CLS} font-mono text-xs`}
                          />
                        </div>
                        <div className="lg:col-span-4 space-y-2">
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">
                              名称格式（支持 {'{target}'}）
                            </label>
                            <input
                              value={grp.draft.name_template}
                              onChange={(e) =>
                                updateGroup(grp.uid, { draft: { ...grp.draft, name_template: e.target.value } })
                              }
                              className={`${INPUT_CLS} font-mono text-xs`}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-secondary font-medium mb-1">超时（分钟，可选）</label>
                            <input
                              type="number"
                              min={0}
                              placeholder="不限"
                              value={
                                grp.draft.timeout_seconds > 0
                                  ? String(Math.round(grp.draft.timeout_seconds / 60))
                                  : ''
                              }
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                updateGroup(grp.uid, {
                                  draft: {
                                    ...grp.draft,
                                    timeout_seconds:
                                      raw === '' ? 0 : Math.max(0, Math.round(Number(raw) || 0)) * 60,
                                  },
                                });
                              }}
                              className={`${INPUT_CLS} text-xs`}
                            />
                          </div>
                        </div>
                      </div>

                      {/* Advanced Template Editor Toggle */}
                      <div className="pt-2 border-t border-line">
                        <button
                          type="button"
                          onClick={() => updateGroup(grp.uid, { advancedOpen: !grp.advancedOpen })}
                          className="w-full flex items-center justify-between text-xs py-1 text-ink-secondary hover:text-ink"
                        >
                          <span className="font-medium flex items-center gap-1.5 min-w-0">
                            {grp.advancedOpen ? (
                              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="truncate">编辑描述、目标与规则</span>
                          </span>
                          <span className={gate.pass ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
                            {gate.pass ? (
                              <span className="inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3 h-3" /> 目标已就绪
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1">
                                <AlertCircle className="w-3 h-3" /> 目标偏短
                              </span>
                            )}
                          </span>
                        </button>

                        {grp.advancedOpen && (
                          <div className="pt-3">
                            <TaskTemplateEditor
                              draft={grp.draft}
                              onChange={(nextDraft) => updateGroup(grp.uid, { draft: nextDraft })}
                              onPatch={(updater) =>
                                setGroups((prev) =>
                                  prev.map((g) => (g.uid === grp.uid ? { ...g, draft: updater(g.draft) } : g)),
                                )
                              }
                              editorKey={grp.uid}
                              disabled={submitting}
                              existingCategories={categories}
                              clusterCategories={clusterCategories}
                              onRefreshCategories={() => void loadClusterCategories()}
                              loadingCategories={loadingCategories}
                              llmTemplates={llmTemplates}
                              onNavigate={onNavigate}
                              notify={notify}
                              hideTemplateName
                            />
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}

            <datalist id="dispatch-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </div>

          {/* Right Sticky Summary & Job Monitor */}
          <div className="xl:col-span-4 xl:sticky xl:top-0 space-y-4">
            <div className="bg-surface border border-line rounded-xl p-4 space-y-4">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-subtle border border-line rounded-lg py-2 px-2">
                  <div className="text-[11px] text-ink-muted">分组</div>
                  <div className="text-base font-bold text-ink tabular-nums">{groups.length}</div>
                </div>
                <div className="bg-subtle border border-line rounded-lg py-2 px-2">
                  <div className="text-[11px] text-ink-muted">总目标</div>
                  <div className="text-base font-bold text-brand-fg tabular-nums">{totalParsedTargets}</div>
                </div>
                <div className="bg-subtle border border-line rounded-lg py-2 px-2">
                  <div className="text-[11px] text-ink-muted">就绪节点</div>
                  <div className="text-base font-bold text-ink tabular-nums">{readyNodes.length}</div>
                </div>
              </div>

              {preview?.overlap_nodes && preview.overlap_nodes.length > 0 && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                  提示：{preview.overlap_nodes.map((o) => `${o.node_name} (${o.groups.length} 组)`).join('、')}{' '}
                  将并发接收多个分组任务。
                </div>
              )}

              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={totalParsedTargets === 0 || readyNodes.length === 0}
                  onClick={() => void handlePreview()}
                  className={`w-full h-9 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${BTN_SECONDARY}`}
                >
                  <Eye className="w-4 h-4 text-brand-fg shrink-0" /> 预览分配方案
                </button>
                <button
                  type="button"
                  disabled={submitting || readyNodes.length === 0 || totalParsedTargets === 0}
                  onClick={() => void handleDispatch()}
                  className={`w-full h-9 text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${BTN_PRIMARY}`}
                >
                  <Play className="w-4 h-4 shrink-0" /> {submitting ? '正在并发下发…' : '立即并发下发'}
                </button>
              </div>
            </div>

            {preview && (
              <div className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
                <div className="text-xs font-semibold text-ink tabular-nums">
                  分配预览：{preview.assignments.length} 条任务 → {preview.nodes_count} 台节点
                </div>
                <div className="max-h-56 overflow-y-auto scrollbar-stable border border-line rounded-lg divide-y divide-line">
                  {preview.assignments.map((a, idx) => (
                    <div key={idx} className="p-2.5 text-xs space-y-0.5 hover:bg-subtle/60">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-brand-fg">{a.node_name}</span>
                        <span className="text-[11px] text-ink-muted truncate">{a.group_label || '默认组'}</span>
                      </div>
                      <div className="font-mono text-ink truncate">{a.target}</div>
                      <div className="text-[11px] text-ink-muted flex justify-between gap-2">
                        <span className="truncate">{a.name}</span>
                        <span className="font-mono text-emerald-600 dark:text-emerald-400 shrink-0">
                          {a.scope_preview}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {dispatchJob && (
              <div className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-ink tabular-nums">
                    下发进度 ({dispatchJob.succeeded_nodes}/{dispatchJob.total_nodes})
                  </div>
                  <StatusBadge status={dispatchJob.status} />
                </div>
                <div className="space-y-2 max-h-56 overflow-y-auto scrollbar-stable">
                  {(dispatchJob.nodes || []).map((n) => (
                    <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-ink">{n.node_name}</span>
                        <StatusBadge status={n.status} />
                      </div>
                      {n.error && <div className="text-[11px] text-rose-500">{n.error}</div>}
                      <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap max-h-24 overflow-y-auto">
                        {n.log_text || '正在连接节点…'}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </Drawer>

      {/* Save Group As Template Modal */}
      <Modal
        open={Boolean(saveAsModal)}
        onClose={() => setSaveAsModal(null)}
        title="另存为模板"
        subtitle="保存当前分组配置为可复用模板"
        maxWidth="max-w-md"
      >
        {saveAsModal && (
          <div className="space-y-3 text-xs">
            <div>
              <label className="block text-ink-secondary font-medium mb-1">模板名称 *</label>
              <input
                value={saveAsModal.name}
                onChange={(e) => setSaveAsModal({ ...saveAsModal, name: e.target.value })}
                placeholder="例如：内网综合评估模板"
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-ink-secondary font-medium mb-1">任务分类（可选）</label>
              <input
                value={saveAsModal.category}
                onChange={(e) => setSaveAsModal({ ...saveAsModal, category: e.target.value })}
                placeholder="例如：内网安全"
                className={INPUT_CLS}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <button
                type="button"
                onClick={() => setSaveAsModal(null)}
                className={`h-8 min-w-[72px] px-3 inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
              >
                取消
              </button>
              <button
                type="button"
                disabled={saveAsModal.saving}
                onClick={() => void handleSaveAsTemplate()}
                className={`h-8 min-w-[88px] px-3 inline-flex items-center justify-center whitespace-nowrap ${BTN_PRIMARY}`}
              >
                {saveAsModal.saving ? '保存中…' : '保存模板'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};

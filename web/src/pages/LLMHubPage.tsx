import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  Gauge,
  Layers,
  Link2,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { Sub2ApiPanel } from '../components/Sub2ApiPanel';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import type {
  BatchTaskLLMUpdateResult,
  ClusterTaskLLMRow,
  ClusterTelemetry,
  JobRecord,
  LLMTemplatePublic,
  NodePublic,
  Sub2ApiConfigPublic,
} from '../types';

interface LLMHubPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  embedded?: boolean;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface LatencyResult {
  ok: boolean;
  latency_ms: number;
  status_code: number;
  error?: string;
}

const EMPTY_TPL = {
  name: '',
  format: 'openai' as LLMTemplatePublic['format'],
  base_url: '',
  proxy: '',
  model: '',
  api_key: '',
  is_default: true,
  priority: 10,
  streaming: true,
  context_window_k: 200,
  max_tokens: 0,
};

function formatProtocolLabel(format: LLMTemplatePublic['format']): string {
  switch (format) {
    case 'openai':
      return 'OpenAI 兼容';
    case 'anthropic':
      return 'Anthropic';
    case 'openai-responses':
      return 'OpenAI Responses';
    case 'bedrock-gateway':
      return 'Bedrock Gateway';
    default:
      return format;
  }
}

function renderLatencyPill(res: LatencyResult) {
  if (!res.ok) {
    return (
      <span
        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-400 max-w-full min-w-0"
        title={res.error || '连接失败'}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
        <span className="truncate">{res.error || '连接失败'}</span>
        {res.latency_ms > 0 && <span className="font-mono tabular-nums opacity-75 shrink-0">{res.latency_ms} ms</span>}
      </span>
    );
  }
  const fast = res.latency_ms < 1200;
  const medium = res.latency_ms < 3500;
  const cls = fast
    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
    : medium
      ? 'bg-amber-500/10 border-amber-500/30 text-amber-600 dark:text-amber-400'
      : 'bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-400';
  const dotCls = fast ? 'bg-emerald-500' : medium ? 'bg-amber-500' : 'bg-rose-500';
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] border font-mono ${cls}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dotCls}`} />
      <span>{res.latency_ms} ms</span>
    </span>
  );
}

export const LLMHubPage: React.FC<LLMHubPageProps> = ({
  nodes,
  templates,
  embedded = false,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<'health' | 'tasks' | 'sub2api'>('health');
  const [sub2apiConfigured, setSub2apiConfigured] = useState(false);

  // Quick inline setup form (shown directly when templates.length === 0)
  const [quickForm, setQuickForm] = useState(EMPTY_TPL);
  const [quickAdvancedParams, setQuickAdvancedParams] = useState(false);
  const [quickModels, setQuickModels] = useState<string[]>([]);
  const [quickModelQuery, setQuickModelQuery] = useState('');
  const [quickFetchingModels, setQuickFetchingModels] = useState(false);
  const [quickFetchMeta, setQuickFetchMeta] = useState<string>('');
  const [quickTesting, setQuickTesting] = useState(false);
  const [quickLatency, setQuickLatency] = useState<LatencyResult | null>(null);
  const [quickMultiMode, setQuickMultiMode] = useState(false);
  const [quickBatchModels, setQuickBatchModels] = useState<string[]>([]);
  const [batchImporting, setBatchImporting] = useState(false);

  // Saved-row latency map
  const [rowTestingId, setRowTestingId] = useState<string | null>(null);
  const [rowLatencyMap, setRowLatencyMap] = useState<Record<string, LatencyResult>>({});

  // Optional selective node sync
  const [nodePickerOpen, setNodePickerOpen] = useState(false);
  const [selectedTplIds, setSelectedTplIds] = useState<string[]>([]);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [syncJob, setSyncJob] = useState<JobRecord | null>(null);

  // Per-task cluster LLM view & hot-switch
  const [taskRows, setTaskRows] = useState<ClusterTaskLLMRow[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [taskNodeFilter, setTaskNodeFilter] = useState('');
  const [taskStatusFilter, setTaskStatusFilter] = useState('');
  const [taskSearch, setTaskSearch] = useState('');
  const [selectedTaskKeys, setSelectedTaskKeys] = useState<Record<string, { node_id: string; task_id: string }>>({});
  const [batchTaskTplIds, setBatchTaskTplIds] = useState<string[]>([]);
  const [batchTaskRotate, setBatchTaskRotate] = useState(true);
  const [switchingTasks, setSwitchingTasks] = useState(false);

  const [telemetry, setTelemetry] = useState<ClusterTelemetry | null>(null);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);

  // Create / Edit modal
  const [tplOpen, setTplOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tplForm, setTplForm] = useState(EMPTY_TPL);
  const [modalAdvancedParams, setModalAdvancedParams] = useState(false);
  const [modalModels, setModalModels] = useState<string[]>([]);
  const [modalModelQuery, setModalModelQuery] = useState('');
  const [modalFetchingModels, setModalFetchingModels] = useState(false);
  const [modalFetchMeta, setModalFetchMeta] = useState('');
  const [modalTesting, setModalTesting] = useState(false);
  const [modalLatency, setModalLatency] = useState<LatencyResult | null>(null);
  const [modalMultiMode, setModalMultiMode] = useState(false);
  const [modalBatchModels, setModalBatchModels] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  // Delete confirm & legacy cleanup
  const [confirmDelete, setConfirmDelete] = useState<LLMTemplatePublic | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [cleanup, setCleanup] = useState<{ gateway: string; legacy: Array<{ id: string; name: string }> } | null>(null);
  const [cleaning, setCleaning] = useState(false);

  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );
  const trippedCount = (telemetry?.totals.tripped_providers ?? 0) + (telemetry?.totals.degraded_providers ?? 0);

  const refreshGateway = useCallback(async () => {
    setSub2apiConfigured(true);
    await onRefresh();
  }, [onRefresh]);

  const previewCleanup = async () => {
    try {
      const catalog = await apiFetch<{
        gateway: string;
        templates: LLMTemplatePublic[];
        legacy: Array<{ id: string; name: string }>;
      }>('/api/llm-templates');
      if (!catalog.gateway || !catalog.templates.length) {
        notify('error', '请先在「网关接入」中配置网关并导入模型');
      } else if (!catalog.legacy.length) {
        notify('success', '当前无可清理的旧模板');
      } else {
        setCleanup(catalog);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const confirmCleanup = async () => {
    if (!cleanup || cleaning) return;
    setCleaning(true);
    try {
      const result = await apiFetch<{ deleted_count: number }>('/api/llm-templates/cleanup-non-gateway', {
        method: 'POST',
        body: JSON.stringify({ gateway: cleanup.gateway, ids: cleanup.legacy.map((t) => t.id) }),
      });
      setSelectedTplIds([]);
      setBatchTaskTplIds([]);
      notify('success', `已清理 ${result.deleted_count} 个旧模板`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
      setCleanup(null);
    }
  };

  const loadTelemetry = useCallback(async () => {
    setLoadingTelemetry(true);
    try {
      const res = await apiFetch<ClusterTelemetry>('/api/cluster/telemetry');
      setTelemetry(res);
    } catch {
      // ignore
    } finally {
      setLoadingTelemetry(false);
    }
  }, []);

  const taskRequest = useRef(0);
  const loadTaskLLMs = useCallback(async () => {
    const request = ++taskRequest.current;
    setLoadingTasks(true);
    try {
      const res = await apiFetch<{ tasks: ClusterTaskLLMRow[] }>('/api/cluster/task-llm');
      if (request === taskRequest.current) setTaskRows(res.tasks || []);
    } catch {
      // ignore
    } finally {
      if (request === taskRequest.current) setLoadingTasks(false);
    }
  }, []);

  useEffect(() => {
    void loadTelemetry();
    void loadTaskLLMs();
    void apiFetch<{ config: Sub2ApiConfigPublic }>('/api/sub2api/config')
      .then((res) => setSub2apiConfigured(Boolean(res.config?.base_url)))
      .catch(() => {});
  }, [loadTelemetry, loadTaskLLMs]);

  useEffect(() => {
    if (!syncJob?.id || syncJob.status !== 'running') return;
    return openJobStream(syncJob.id, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setSyncJob(ev.job);
        if (ev.type === 'job' && ev.job.status !== 'running') {
          void onRefresh();
          void loadTelemetry();
        }
      } else if (ev.type === 'node') {
        setSyncJob((prev) =>
          prev && prev.id === ev.jobId
            ? { ...prev, nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)) }
            : prev,
        );
      } else if (ev.type === 'log') {
        setSyncJob((prev) =>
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
  }, [syncJob?.id, syncJob?.status, onRefresh, loadTelemetry]);

  const discoverModelsForForm = async (opts: {
    form: typeof EMPTY_TPL;
    templateId?: string | null;
    setFetching: (v: boolean) => void;
    setModels: (m: string[]) => void;
    setMeta: (s: string) => void;
    onAutoPick: (modelId: string) => void;
  }) => {
    if (!opts.form.base_url.trim()) {
      notify('error', '请输入 API 地址');
      return;
    }
    if (!opts.form.api_key.trim() && !opts.templateId) {
      notify('error', '请输入 API 密钥');
      return;
    }
    opts.setFetching(true);
    opts.setMeta('');
    try {
      const res = await apiFetch<{ models: string[]; count: number; latency_ms: number }>(
        '/api/llm-templates/discover-models',
        {
          method: 'POST',
          body: JSON.stringify({
            format: opts.form.format,
            base_url: opts.form.base_url.trim(),
            api_key: opts.form.api_key.trim(),
            template_id: opts.templateId || undefined,
          }),
        },
      );
      opts.setModels(res.models || []);
      opts.setMeta(`${res.count} 项 · ${res.latency_ms} ms`);
      if ((res.models || []).length === 0) {
        notify('error', '连接成功，当前密钥暂无可用模型');
      } else {
        if (!opts.form.model.trim()) {
          const preferred =
            res.models.find((id) => !/embed|whisper|tts|dall-e|moderation|rerank/i.test(id)) || res.models[0];
          opts.onAutoPick(preferred);
        }
        notify('success', `已获取 ${res.count} 个可用模型（${res.latency_ms} ms）`);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      opts.setFetching(false);
    }
  };

  const testLatencyForForm = async (opts: {
    form: typeof EMPTY_TPL;
    templateId?: string | null;
    setTesting: (v: boolean) => void;
    setResult: (r: LatencyResult | null) => void;
  }) => {
    if (!opts.form.api_key.trim() && !opts.templateId) {
      notify('error', '请输入 API 密钥');
      return;
    }
    if (!opts.form.model.trim()) {
      notify('error', '请输入或选择模型名称');
      return;
    }
    opts.setTesting(true);
    opts.setResult(null);
    try {
      const res = await apiFetch<LatencyResult>('/api/llm-templates/test-latency', {
        method: 'POST',
        body: JSON.stringify({
          format: opts.form.format,
          base_url: opts.form.base_url.trim(),
          api_key: opts.form.api_key.trim(),
          model: opts.form.model.trim(),
          template_id: opts.templateId || undefined,
        }),
      });
      opts.setResult(res);
      if (res.ok) {
        notify('success', `连接正常 · ${res.latency_ms} ms`);
      } else {
        notify('error', res.error || '延迟检测失败');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      opts.setResult({ ok: false, latency_ms: 0, status_code: 0, error: msg });
      notify('error', msg);
    } finally {
      opts.setTesting(false);
    }
  };

  const handleRowLatencyTest = async (t: LLMTemplatePublic) => {
    setRowTestingId(t.id);
    try {
      const res = await apiFetch<LatencyResult>('/api/llm-templates/test-latency', {
        method: 'POST',
        body: JSON.stringify({ template_id: t.id }),
      });
      setRowLatencyMap((prev) => ({ ...prev, [t.id]: res }));
      if (res.ok) notify('success', `${t.model} · ${res.latency_ms} ms`);
      else notify('error', `${t.model}：${res.error || '连接失败'}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRowLatencyMap((prev) => ({ ...prev, [t.id]: { ok: false, latency_ms: 0, status_code: 0, error: msg } }));
      notify('error', msg);
    } finally {
      setRowTestingId(null);
    }
  };

  const syncTemplatesToNodes = async (templateIds: string[], nodeIds: string[]) => {
    if (templateIds.length === 0) {
      notify('error', '请先配置模型');
      return;
    }
    if (nodeIds.length === 0) {
      notify('error', '当前无在线节点可同步');
      return;
    }
    const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-llm', {
      method: 'POST',
      body: JSON.stringify({ node_ids: nodeIds, template_ids: templateIds }),
    });
    setSyncJob(res.job);
    notify('success', `已下发至 ${res.job.total_nodes} 台节点`);
  };

  const saveFormPayload = async (
    form: typeof EMPTY_TPL,
    opts: { editId: string | null; syncAllAfter: boolean },
  ): Promise<boolean> => {
    const model = form.model.trim();
    if (!model) {
      notify('error', '请输入模型名称');
      return false;
    }
    const payload = {
      ...form,
      name: form.name.trim() || model,
      model,
      base_url: form.base_url.trim(),
      proxy: form.proxy.trim(),
    };
    setSaving(true);
    try {
      let savedId = opts.editId || '';
      if (opts.editId) {
        await apiFetch(`/api/llm-templates/${opts.editId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        notify('success', `已更新「${payload.name}」`);
      } else {
        const created = await apiFetch<{ template?: LLMTemplatePublic }>('/api/llm-templates', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        savedId = created.template?.id || '';
        notify('success', `已保存「${payload.name}」`);
      }
      await onRefresh();
      if (opts.syncAllAfter && readyNodes.length > 0 && savedId) {
        await syncTemplatesToNodes(
          [savedId],
          readyNodes.map((n) => n.id),
        );
      }
      return true;
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleQuickSave = async (e: React.FormEvent, syncAllAfter: boolean) => {
    e.preventDefault();
    const ok = await saveFormPayload(quickForm, { editId: null, syncAllAfter });
    if (ok) {
      setQuickForm(EMPTY_TPL);
      setQuickModels([]);
      setQuickLatency(null);
      setQuickAdvancedParams(false);
    }
  };

  const handleModalSave = async (e: React.FormEvent, syncAllAfter = false) => {
    e.preventDefault();
    const ok = await saveFormPayload(tplForm, { editId: editingId, syncAllAfter });
    if (ok) {
      setTplOpen(false);
    }
  };

  const handleBatchImportModels = async (
    selectedModels: string[],
    form: typeof EMPTY_TPL,
    opts: { isModal: boolean; onClear: () => void },
  ) => {
    if (selectedModels.length === 0) {
      notify('error', '请先选择要导入的模型');
      return;
    }
    if (!form.api_key.trim()) {
      notify('error', '批量导入为工作模型模板时请填写 API 密钥');
      return;
    }
    setBatchImporting(true);
    try {
      const baseNormalized = form.base_url.trim().replace(/\/+$/, '');
      const existingSet = new Set(
        templates.map((t) => `${t.format}|${t.base_url.trim().replace(/\/+$/, '')}|${t.model.trim()}`),
      );
      let createdCount = 0;
      let skippedCount = 0;
      let firstCreated = templates.length === 0;
      for (const rawModel of selectedModels) {
        const m = rawModel.trim();
        if (!m) continue;
        const dedupKey = `${form.format}|${baseNormalized}|${m}`;
        if (existingSet.has(dedupKey)) {
          skippedCount += 1;
          continue;
        }
        await apiFetch('/api/llm-templates', {
          method: 'POST',
          body: JSON.stringify({
            name: m,
            format: form.format,
            base_url: form.base_url.trim(),
            proxy: form.proxy.trim(),
            model: m,
            api_key: form.api_key.trim(),
            is_default: firstCreated,
            priority: form.priority,
            streaming: form.streaming,
            context_window_k: form.context_window_k,
            max_tokens: form.max_tokens,
          }),
        });
        existingSet.add(dedupKey);
        firstCreated = false;
        createdCount += 1;
      }
      await onRefresh();
      opts.onClear();
      if (opts.isModal && createdCount > 0) {
        setTplOpen(false);
      }
      if (createdCount === 0 && skippedCount > 0) {
        notify('error', `所选 ${skippedCount} 个模型均已存在，未重复导入`);
      } else {
        notify(
          'success',
          `已批量导入 ${createdCount} 个工作模型模板${skippedCount > 0 ? `（跳过 ${skippedCount} 个已存在）` : ''}`,
        );
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBatchImporting(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/llm-templates/${confirmDelete.id}`, { method: 'DELETE' });
      setSelectedTplIds((prev) => prev.filter((id) => id !== confirmDelete.id));
      notify('success', `已删除「${confirmDelete.name}」`);
      setConfirmDelete(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const handleBatchSync = async (overrideTplIds?: string[], overrideNodeIds?: string[]) => {
    const tpls = overrideTplIds ?? (selectedTplIds.length > 0 ? selectedTplIds : templates.map((t) => t.id));
    const targets = overrideNodeIds ?? (selectedNodeIds.length > 0 ? selectedNodeIds : readyNodes.map((n) => n.id));
    try {
      await syncTemplatesToNodes(tpls, targets);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetPool = async (nodeIds: string[]) => {
    if (nodeIds.length === 0) return;
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/llm-pool/reset', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodeIds }),
      });
      setSyncJob(res.job);
      notify('success', `已重置 ${nodeIds.length} 台节点熔断`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const filteredTaskRows = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return taskRows.filter((r) => {
      if (taskNodeFilter && r.node_id !== taskNodeFilter) return false;
      if (taskStatusFilter && r.task_status.toLowerCase() !== taskStatusFilter) return false;
      if (!q) return true;
      return (
        r.node_name.toLowerCase().includes(q) ||
        r.task_name.toLowerCase().includes(q) ||
        r.task_id.toLowerCase().includes(q) ||
        r.active_model.toLowerCase().includes(q) ||
        r.active_profile_name.toLowerCase().includes(q)
      );
    });
  }, [taskRows, taskNodeFilter, taskStatusFilter, taskSearch]);

  const selectedTaskList = Object.values(selectedTaskKeys);

  const handleBatchSwitchTaskLLMs = async () => {
    if (selectedTaskList.length === 0) {
      notify('error', '请选择至少一个任务');
      return;
    }
    setSwitchingTasks(true);
    try {
      const res = await apiFetch<{ results: BatchTaskLLMUpdateResult[] }>('/api/cluster/task-llm/batch-update', {
        method: 'POST',
        body: JSON.stringify({
          targets: selectedTaskList,
          llm_template_ids: batchTaskTplIds,
          llm_rotate: batchTaskRotate,
          auto_sync_missing_llm: true,
        }),
      });
      const okCount = (res.results || []).filter((r) => r.ok).length;
      const failCount = (res.results || []).length - okCount;
      await Promise.all([loadTaskLLMs(), loadTelemetry()]);
      notify(
        failCount > 0 && okCount === 0 ? 'error' : 'success',
        `切换完成：成功 ${okCount}/${res.results.length}${batchTaskTplIds.length === 0 ? '（已恢复默认）' : ''}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingTasks(false);
    }
  };

  const openCreateModal = () => {
    setEditingId(null);
    setTplForm({ ...EMPTY_TPL, is_default: templates.length === 0 });
    setModalAdvancedParams(false);
    setModalModels([]);
    setModalModelQuery('');
    setModalFetchMeta('');
    setModalLatency(null);
    setModalMultiMode(false);
    setModalBatchModels([]);
    setTplOpen(true);
  };

  const openEditModal = (t: LLMTemplatePublic) => {
    setEditingId(t.id);
    setTplForm({
      name: t.name,
      format: t.format,
      base_url: t.base_url,
      proxy: t.proxy,
      model: t.model,
      api_key: '',
      is_default: t.is_default,
      priority: t.priority,
      streaming: t.streaming,
      context_window_k: t.context_window_k,
      max_tokens: t.max_tokens,
    });
    setModalAdvancedParams(false);
    setModalModels([]);
    setModalModelQuery('');
    setModalFetchMeta('');
    setModalLatency(rowLatencyMap[t.id] ?? null);
    setModalMultiMode(false);
    setModalBatchModels([]);
    setTplOpen(true);
  };

  const renderBaseUrlPlaceholder = (format: LLMTemplatePublic['format']) =>
    format === 'anthropic' ? 'https://api.example.com' : 'https://api.example.com/v1';

  const renderModelPicker = (opts: {
    models: string[];
    query: string;
    setQuery: (q: string) => void;
    meta: string;
    selectedModel: string;
    onPick: (m: string) => void;
    multiMode: boolean;
    onToggleMultiMode: () => void;
    batchModels: string[];
    setBatchModels: React.Dispatch<React.SetStateAction<string[]>>;
    onBatchImport: () => void;
    onClose: () => void;
  }) => {
    if (opts.models.length === 0) return null;
    const q = opts.query.trim().toLowerCase();
    const filtered = q ? opts.models.filter((m) => m.toLowerCase().includes(q)) : opts.models;
    const batchSet = new Set(opts.batchModels);
    return (
      <div className="rounded-lg border border-line bg-subtle/60 p-3 space-y-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ink-secondary font-medium">
            可用模型{opts.meta ? <span className="ml-1.5 font-mono text-ink-muted">({opts.meta})</span> : null}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {opts.models.length > 6 && (
              <div className="relative w-40">
                <Search className="w-3 h-3 text-ink-muted absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  value={opts.query}
                  onChange={(e) => opts.setQuery(e.target.value)}
                  placeholder="搜索模型"
                  className={`${INPUT_CLS} h-7 pl-6 py-0 text-xs`}
                />
              </div>
            )}
            <button
              type="button"
              onClick={opts.onToggleMultiMode}
              className={`h-7 min-w-[82px] px-2.5 rounded-md border inline-flex items-center justify-center whitespace-nowrap shrink-0 transition-colors ${
                opts.multiMode
                  ? 'border-brand bg-brand-soft text-brand-fg font-medium'
                  : 'border-line bg-surface text-ink-secondary hover:text-ink'
              }`}
            >
              {opts.multiMode ? '退出多选' : '多选导入'}
            </button>
            <button
              type="button"
              onClick={opts.onClose}
              className="p-1 text-ink-muted hover:text-ink shrink-0"
              title="收起"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5 max-h-44 overflow-y-auto">
          {filtered.map((m) => {
            const active = opts.multiMode ? batchSet.has(m) : opts.selectedModel === m;
            return (
              <button
                key={m}
                type="button"
                onClick={() => {
                  if (opts.multiMode) {
                    opts.setBatchModels((prev) =>
                      prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m],
                    );
                  } else {
                    opts.onPick(m);
                  }
                }}
                className={`px-2.5 py-1 rounded-md font-mono text-[11px] border inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-primary text-primary-ink border-primary font-medium'
                    : 'bg-surface border-line text-ink-secondary hover:border-brand hover:text-ink'
                }`}
              >
                {active && <Check className="w-3 h-3 shrink-0" />}
                <span>{m}</span>
              </button>
            );
          })}
          {filtered.length === 0 && <span className="text-ink-muted py-1">无匹配模型</span>}
        </div>
        {opts.multiMode && (
          <div className="pt-2 border-t border-line flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 text-[11px] text-ink-muted tabular-nums">
              <span>已选 {opts.batchModels.length} 个</span>
              <button
                type="button"
                onClick={() => opts.setBatchModels(filtered)}
                className="text-brand-fg hover:underline whitespace-nowrap"
              >
                全选当前 ({filtered.length})
              </button>
              {opts.batchModels.length > 0 && (
                <button
                  type="button"
                  onClick={() => opts.setBatchModels([])}
                  className="text-ink-muted hover:text-ink whitespace-nowrap"
                >
                  清空
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={batchImporting || opts.batchModels.length === 0}
              onClick={opts.onBatchImport}
              className={`h-7 min-w-[132px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_PRIMARY}`}
            >
              {batchImporting ? (
                <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              ) : (
                <Plus className="w-3 h-3 shrink-0" />
              )}
              <span>
                {batchImporting ? '导入中…' : `一键导入 (${opts.batchModels.length})`}
              </span>
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Clean Minimal Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {!embedded && <h2 className="text-base font-semibold text-ink">模型</h2>}
          {(templates.length > 0 || embedded) && (
            <span className="text-xs text-ink-muted tabular-nums">
              已配置 {templates.length} 项 · 在线节点 {readyNodes.length} 台
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const next = !advancedOpen;
              setAdvancedOpen(next);
              if (next) {
                void loadTelemetry();
                void loadTaskLLMs();
              }
            }}
            className={`h-8 min-w-[100px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${
              advancedOpen
                ? 'rounded-lg border border-brand bg-brand-soft text-brand-fg font-medium'
                : BTN_SECONDARY
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
            <span>高级选项</span>
            {trippedCount > 0 && (
              <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" title={`${trippedCount} 项熔断或降级`} />
            )}
          </button>

          {!advancedOpen && templates.length > 0 && (
            <>
              <button
                type="button"
                disabled={readyNodes.length === 0}
                onClick={() => void handleBatchSync()}
                className={`h-8 min-w-[148px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
              >
                <Send className="w-3.5 h-3.5 shrink-0" />
                <span>同步至全部 ({readyNodes.length})</span>
              </button>
              <button
                type="button"
                onClick={openCreateModal}
                className={`h-8 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
              >
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>添加模型</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main Simple View vs. Advanced Tools View */}
      {!advancedOpen ? (
        <>
          {templates.length === 0 ? (
            /* Clean 4-field inline setup card with live pull-models & latency test */
            <form
              onSubmit={(e) => void handleQuickSave(e, readyNodes.length > 0)}
              className="bg-surface border border-line rounded-xl p-6 max-w-2xl space-y-4 text-sm"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-brand-soft text-brand-fg flex items-center justify-center shrink-0">
                  <Cpu className="w-4 h-4" />
                </div>
                <div>
                  <div className="font-semibold text-ink">模型服务</div>
                  <div className="text-xs text-ink-muted">配置模型接口与密钥，统一分发至集群节点</div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div className="sm:col-span-2">
                  <label className="block text-xs text-ink-muted mb-1">API 地址 *</label>
                  <input
                    required
                    value={quickForm.base_url}
                    onChange={(e) => {
                      setQuickForm({ ...quickForm, base_url: e.target.value });
                      setQuickLatency(null);
                    }}
                    placeholder={renderBaseUrlPlaceholder(quickForm.format)}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-muted mb-1">协议类型 *</label>
                  <select
                    value={quickForm.format}
                    onChange={(e) => {
                      setQuickForm({ ...quickForm, format: e.target.value as LLMTemplatePublic['format'] });
                      setQuickLatency(null);
                    }}
                    className={SELECT_CLS}
                  >
                    <option value="openai">OpenAI 兼容</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="openai-responses">OpenAI Responses</option>
                    <option value="bedrock-gateway">Bedrock</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs text-ink-muted mb-1">API 密钥 *</label>
                <input
                  required
                  type="password"
                  value={quickForm.api_key}
                  onChange={(e) => {
                    setQuickForm({ ...quickForm, api_key: e.target.value });
                    setQuickLatency(null);
                  }}
                  placeholder="sk-..."
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>

              <div className="space-y-2.5">
                <label className="block text-xs text-ink-muted">模型名称 *</label>
                <div className="flex gap-2">
                  <input
                    required
                    value={quickForm.model}
                    onChange={(e) => {
                      setQuickForm({ ...quickForm, model: e.target.value });
                      setQuickLatency(null);
                    }}
                    placeholder="输入模型名称，或自动获取"
                    className={`${INPUT_CLS} font-mono flex-1`}
                  />
                  <button
                    type="button"
                    disabled={quickFetchingModels}
                    onClick={() =>
                      void discoverModelsForForm({
                        form: quickForm,
                        setFetching: setQuickFetchingModels,
                        setModels: (m) => {
                          setQuickModels(m);
                          setQuickBatchModels([]);
                        },
                        setMeta: setQuickFetchMeta,
                        onAutoPick: (m) => setQuickForm((prev) => ({ ...prev, model: m })),
                      })
                    }
                    className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
                  >
                    {quickFetchingModels ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : (
                      <Download className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{quickFetchingModels ? '拉取中…' : '拉取模型'}</span>
                  </button>
                </div>

                {renderModelPicker({
                  models: quickModels,
                  query: quickModelQuery,
                  setQuery: setQuickModelQuery,
                  meta: quickFetchMeta,
                  selectedModel: quickForm.model,
                  onPick: (m) => {
                    setQuickForm((prev) => ({ ...prev, model: m }));
                    setQuickLatency(null);
                  },
                  multiMode: quickMultiMode,
                  onToggleMultiMode: () => setQuickMultiMode((v) => !v),
                  batchModels: quickBatchModels,
                  setBatchModels: setQuickBatchModels,
                  onBatchImport: () =>
                    void handleBatchImportModels(quickBatchModels, quickForm, {
                      isModal: false,
                      onClear: () => {
                        setQuickBatchModels([]);
                        setQuickMultiMode(false);
                      },
                    }),
                  onClose: () => setQuickModels([]),
                })}
              </div>

              {/* Collapsible Advanced Params */}
              <div className="pt-1 border-t border-line">
                <button
                  type="button"
                  onClick={() => setQuickAdvancedParams((v) => !v)}
                  className="text-xs text-ink-muted hover:text-ink inline-flex items-center gap-1 py-1"
                >
                  {quickAdvancedParams ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  高级参数
                </button>
                {quickAdvancedParams && (
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block text-ink-muted mb-1">显示名称（可选）</label>
                      <input
                        value={quickForm.name}
                        onChange={(e) => setQuickForm({ ...quickForm, name: e.target.value })}
                        placeholder="默认使用模型名称"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">代理服务器（可选）</label>
                      <input
                        value={quickForm.proxy}
                        onChange={(e) => setQuickForm({ ...quickForm, proxy: e.target.value })}
                        placeholder="http://127.0.0.1:7890"
                        className={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">优先级</label>
                      <input
                        type="number"
                        value={quickForm.priority}
                        onChange={(e) => setQuickForm({ ...quickForm, priority: Number(e.target.value) })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">上下文窗口 (K)</label>
                      <input
                        type="number"
                        value={quickForm.context_window_k}
                        onChange={(e) => setQuickForm({ ...quickForm, context_window_k: Number(e.target.value) })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">最大输出 (max_tokens)</label>
                      <input
                        type="number"
                        value={quickForm.max_tokens}
                        onChange={(e) => setQuickForm({ ...quickForm, max_tokens: Number(e.target.value) })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div className="flex items-end gap-4 pb-2">
                      <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={quickForm.streaming}
                          onChange={(e) => setQuickForm({ ...quickForm, streaming: e.target.checked })}
                        />
                        流式传输
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={quickForm.is_default}
                          onChange={(e) => setQuickForm({ ...quickForm, is_default: e.target.checked })}
                        />
                        设为默认
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={quickTesting}
                    onClick={() =>
                      void testLatencyForForm({
                        form: quickForm,
                        setTesting: setQuickTesting,
                        setResult: setQuickLatency,
                      })
                    }
                    className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
                  >
                    {quickTesting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : (
                      <Gauge className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{quickTesting ? '检测中…' : '测试延迟'}</span>
                  </button>
                  {quickLatency && renderLatencyPill(quickLatency)}
                </div>

                <div className="flex items-center gap-2">
                  {readyNodes.length > 0 && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={(e) => void handleQuickSave(e, false)}
                      className={`h-9 min-w-[84px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                    >
                      仅保存
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={saving}
                    className={`h-9 ${readyNodes.length > 0 ? 'min-w-[132px]' : 'min-w-[84px]'} px-3.5 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_PRIMARY}`}
                  >
                    <Send className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {saving
                        ? '保存中…'
                        : readyNodes.length > 0
                          ? `保存并同步 (${readyNodes.length})`
                          : '保存'}
                    </span>
                  </button>
                </div>
              </div>
            </form>
          ) : (
            /* Clean Model List with inline 测速 + 同步 */
            <div className="space-y-4">
              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
                    <tr>
                      <th className="p-3 whitespace-nowrap">模型</th>
                      <th className="p-3 whitespace-nowrap">协议</th>
                      <th className="p-3 whitespace-nowrap">API 地址</th>
                      <th className="p-3 whitespace-nowrap">密钥</th>
                      <th className="p-3 whitespace-nowrap">延迟</th>
                      <th className="p-3 text-right whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {templates.map((t) => {
                      const lat = rowLatencyMap[t.id];
                      const testingThis = rowTestingId === t.id;
                      return (
                        <tr key={t.id} className="hover:bg-subtle/50">
                          <td className="p-3 whitespace-nowrap">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-ink font-mono">{t.model}</span>
                              {t.is_default && (
                                <span className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 whitespace-nowrap shrink-0">
                                  默认
                                </span>
                              )}
                            </div>
                            {t.name && t.name !== t.model && (
                              <div className="text-[11px] text-ink-muted mt-0.5">{t.name}</div>
                            )}
                          </td>
                          <td className="p-3 text-xs text-ink-secondary whitespace-nowrap">
                            {formatProtocolLabel(t.format)}
                          </td>
                          <td className="p-3 text-xs font-mono text-ink-muted whitespace-nowrap max-w-[240px] truncate" title={t.base_url || ''}>
                            {t.base_url || '官方默认'}
                          </td>
                          <td className="p-3 text-xs font-mono text-ink-muted whitespace-nowrap">
                            {t.api_key_hint || '—'}
                          </td>
                          <td className="p-3 whitespace-nowrap">
                            {testingThis ? (
                              <span className="inline-flex items-center gap-1 text-xs text-ink-muted">
                                <Loader2 className="w-3 h-3 animate-spin" /> 检测中…
                              </span>
                            ) : lat ? (
                              renderLatencyPill(lat)
                            ) : (
                              <span className="text-xs text-ink-muted">—</span>
                            )}
                          </td>
                          <td className="p-3 text-right space-x-1.5 whitespace-nowrap">
                            <button
                              type="button"
                              disabled={testingThis}
                              onClick={() => void handleRowLatencyTest(t)}
                              className={`h-7 min-w-[76px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
                              title="测试模型响应延迟"
                            >
                              {testingThis ? (
                                <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                              ) : (
                                <Gauge className="w-3 h-3 shrink-0" />
                              )}
                              <span>{testingThis ? '检测中…' : '测速'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={readyNodes.length === 0}
                              onClick={() => void handleBatchSync([t.id])}
                              className={`h-7 min-w-[68px] px-2.5 text-xs inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                              title="同步至全部在线节点"
                            >
                              <Send className="w-3 h-3 shrink-0" /> 同步
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditModal(t)}
                              className="p-1.5 text-ink-secondary hover:text-brand-fg inline-flex"
                              title="编辑"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDelete(t)}
                              className="p-1.5 text-ink-muted hover:text-rose-500 inline-flex"
                              title="删除"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              </div>

              {/* Optional selective node sync (collapsed by default) */}
              {nodes.length > 1 && (
                <div className="bg-surface border border-line rounded-xl px-4 py-3 text-xs space-y-3">
                  <button
                    type="button"
                    onClick={() => setNodePickerOpen((v) => !v)}
                    className="flex items-center justify-between w-full text-ink-secondary hover:text-ink"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      {nodePickerOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      指定同步节点
                    </span>
                    {selectedNodeIds.length > 0 && (
                      <span className="text-brand-fg">已选 {selectedNodeIds.length} 台</span>
                    )}
                  </button>

                  {nodePickerOpen && (
                    <div className="space-y-3 pt-2 border-t border-line">
                      <div className="flex flex-wrap gap-2">
                        {nodes.map((n) => {
                          const active = selectedNodeIds.includes(n.id);
                          return (
                            <button
                              type="button"
                              key={n.id}
                              onClick={() =>
                                setSelectedNodeIds((prev) =>
                                  prev.includes(n.id) ? prev.filter((x) => x !== n.id) : [...prev, n.id],
                                )
                              }
                              className={`px-2.5 py-1 rounded-lg border flex items-center gap-2 transition-colors ${
                                active
                                  ? 'bg-primary text-primary-ink border-primary'
                                  : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                              }`}
                            >
                              <span>{n.name}</span>
                              <StatusBadge status={n.status} />
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => setSelectedNodeIds(readyNodes.map((n) => n.id))}
                            className="text-brand-fg hover:underline"
                          >
                            全选在线 ({readyNodes.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedNodeIds([])}
                            className="text-ink-muted hover:text-ink"
                          >
                            清空
                          </button>
                        </div>
                        <button
                          type="button"
                          disabled={selectedNodeIds.length === 0}
                          onClick={() => void handleBatchSync(undefined, selectedNodeIds)}
                          className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                        >
                          <Send className="w-3 h-3" /> 同步至已选 ({selectedNodeIds.length})
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Live Sync Job Progress */}
          {syncJob && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-ink">
                  同步进度 ({syncJob.succeeded_nodes}/{syncJob.total_nodes})
                </span>
                <StatusBadge status={syncJob.status} />
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {(syncJob.nodes || []).map((n) => (
                  <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">{n.node_name}</span>
                      <StatusBadge status={n.status} />
                    </div>
                    {n.error && <div className="text-rose-500 mt-1">{n.error}</div>}
                    {n.log_text && (
                      <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap mt-1">
                        {n.log_text}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        /* Advanced Tools Panel */
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 bg-surface border border-line rounded-xl p-2.5">
            <div className="inline-flex rounded-lg bg-subtle border border-line p-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setAdvancedTab('health');
                  void loadTelemetry();
                }}
                className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                  advancedTab === 'health' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
                }`}
              >
                <Activity className="w-3.5 h-3.5" /> 熔断与用量
                {trippedCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px]">{trippedCount}</span>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAdvancedTab('tasks');
                  void loadTaskLLMs();
                }}
                className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                  advancedTab === 'tasks' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
                }`}
              >
                <Layers className="w-3.5 h-3.5" /> 任务热切换 ({taskRows.length})
              </button>
              <button
                type="button"
                onClick={() => setAdvancedTab('sub2api')}
                className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                  advancedTab === 'sub2api' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
                }`}
              >
                <Link2 className="w-3.5 h-3.5" /> 网关接入
                {sub2apiConfigured && (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="已配置网关" />
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void previewCleanup()}
                className={`h-8 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" /> 清理旧模板
              </button>
              <button
                type="button"
                onClick={() => void loadTelemetry()}
                className={`h-8 min-w-[92px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loadingTelemetry ? 'animate-spin' : ''}`} /> 刷新状态
              </button>
            </div>
          </div>

          {advancedTab === 'health' ? (
            <div className="space-y-5">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-surface border border-line rounded-xl p-4">
                  <div className="text-xs text-ink-muted">总控模板数</div>
                  <div className="text-2xl font-bold text-ink mt-1 tabular-nums">{templates.length}</div>
                </div>
                <div className="bg-surface border border-line rounded-xl p-4">
                  <div className="text-xs text-ink-muted">30日集群 Tokens</div>
                  <div className="text-2xl font-bold text-brand-fg mt-1 tabular-nums">
                    {(telemetry?.totals.total_tokens ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="bg-surface border border-line rounded-xl p-4">
                  <div className="text-xs text-ink-muted">估算消耗 (EUR)</div>
                  <div className="text-2xl font-bold text-emerald-500 mt-1 tabular-nums">
                    €{(telemetry?.totals.cost_eur ?? 0).toFixed(4)}
                  </div>
                </div>
                <div className="bg-surface border border-line rounded-xl p-4 flex items-center justify-between">
                  <div>
                    <div className="text-xs text-ink-muted">熔断 / 降级</div>
                    <div
                      className={`text-2xl font-bold mt-1 tabular-nums ${
                        trippedCount > 0 ? 'text-amber-500' : 'text-emerald-500'
                      }`}
                    >
                      {telemetry?.totals.tripped_providers ?? 0} / {telemetry?.totals.degraded_providers ?? 0}
                    </div>
                  </div>
                  {trippedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleResetPool(readyNodes.map((n) => n.id))}
                      className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> 一键重置
                    </button>
                  )}
                </div>
              </div>

              <div className="bg-surface border border-line rounded-xl p-5 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Activity className="w-4 h-4 text-emerald-500" /> 节点模型池状态
                </div>
                {!telemetry || telemetry.pools.length === 0 ? (
                  <div className="py-8 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg">
                    暂无快照，点右上角「刷新状态」拉一次。
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {telemetry.pools.map((p) => (
                      <div key={p.node_id} className="bg-subtle border border-line rounded-lg p-3.5 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-ink">{p.node_name}</span>
                          <div className="flex items-center gap-2">
                            <span className="text-ink-muted">Pool: {p.enabled ? '开' : '关'}</span>
                            <button
                              type="button"
                              onClick={() => void handleResetPool([p.node_id])}
                              className="text-brand-fg hover:underline"
                            >
                              重置熔断
                            </button>
                          </div>
                        </div>
                        <div className="space-y-1">
                          {p.chain.map((m) => (
                            <div
                              key={m.profile_id}
                              className="flex items-center justify-between text-xs bg-surface border border-line rounded px-2.5 py-1.5"
                            >
                              <span className="font-mono text-ink truncate">
                                #{m.priority} {m.name} ({m.model})
                              </span>
                              <StatusBadge
                                status={m.state === 'ok' ? 'running' : m.state === 'tripped' ? 'error' : 'partial'}
                                label={m.state}
                              />
                            </div>
                          ))}
                          {p.chain.length === 0 && (
                            <div className="text-xs text-ink-muted">这台节点还没配远端模型</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : advancedTab === 'tasks' ? (
            <div className="space-y-4">
              <div className="bg-surface border border-line rounded-xl p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-sm text-ink">
                    任务模型热切换（已选 {selectedTaskList.length}）
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={taskNodeFilter}
                      onChange={(e) => setTaskNodeFilter(e.target.value)}
                      className={`${SELECT_CLS} h-8 text-xs w-36`}
                    >
                      <option value="">全部节点</option>
                      {nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={taskStatusFilter}
                      onChange={(e) => setTaskStatusFilter(e.target.value)}
                      className={`${SELECT_CLS} h-8 text-xs w-28`}
                    >
                      <option value="">全部状态</option>
                      <option value="running">运行中</option>
                      <option value="paused">已暂停</option>
                      <option value="done">已完成</option>
                    </select>
                    <div className="relative w-48">
                      <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        value={taskSearch}
                        onChange={(e) => setTaskSearch(e.target.value)}
                        placeholder="搜任务名 / 模型..."
                        className={`${INPUT_CLS} h-8 pl-8 text-xs`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadTaskLLMs()}
                      className={`h-8 min-w-[76px] px-3 inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loadingTasks ? 'animate-spin' : ''}`} /> 刷新
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ink-muted">切到哪个模型（不选则恢复默认）：</span>
                    {templates.map((t) => {
                      const idx = batchTaskTplIds.indexOf(t.id);
                      const active = idx >= 0;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() =>
                            setBatchTaskTplIds((prev) =>
                              prev.includes(t.id) ? prev.filter((id) => id !== t.id) : [...prev, t.id],
                            )
                          }
                          className={`px-2 py-1 rounded-md border transition-colors ${
                            active
                              ? 'bg-primary text-primary-ink border-primary'
                              : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                          }`}
                        >
                          {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                          {t.name} ({t.model})
                        </button>
                      );
                    })}
                    {batchTaskTplIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setBatchTaskTplIds([])}
                        className="text-ink-muted hover:text-ink underline"
                      >
                        清空
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={batchTaskRotate}
                        onChange={(e) => setBatchTaskRotate(e.target.checked)}
                      />
                      自动轮转
                    </label>
                    <button
                      type="button"
                      disabled={switchingTasks || selectedTaskList.length === 0}
                      onClick={() => void handleBatchSwitchTaskLLMs()}
                      className={`h-8 min-w-[120px] px-3.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_PRIMARY}`}
                    >
                      <Send className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {switchingTasks
                          ? '切换中…'
                          : batchTaskTplIds.length === 0
                            ? `恢复默认 (${selectedTaskList.length})`
                            : `切换模型 (${selectedTaskList.length})`}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-subtle text-ink-muted border-b border-line">
                      <tr>
                        <th className="p-3 w-10">
                          <input
                            type="checkbox"
                            checked={
                              filteredTaskRows.length > 0 &&
                              filteredTaskRows.every((r) => Boolean(selectedTaskKeys[`${r.node_id}:${r.task_id}`]))
                            }
                            onChange={(e) => {
                              if (e.target.checked) {
                                const next: Record<string, { node_id: string; task_id: string }> = {};
                                for (const r of filteredTaskRows) {
                                  next[`${r.node_id}:${r.task_id}`] = {
                                    node_id: r.node_id,
                                    task_id: r.task_id,
                                  };
                                }
                                setSelectedTaskKeys(next);
                              } else {
                                setSelectedTaskKeys({});
                              }
                            }}
                          />
                        </th>
                        <th className="p-3 whitespace-nowrap">节点 / 任务</th>
                        <th className="p-3 whitespace-nowrap">状态</th>
                        <th className="p-3 whitespace-nowrap">当前模型</th>
                        <th className="p-3 whitespace-nowrap">链条</th>
                        <th className="p-3 whitespace-nowrap">Token 消耗</th>
                        <th className="p-3 text-right whitespace-nowrap">会话</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {filteredTaskRows.map((r) => {
                        const key = `${r.node_id}:${r.task_id}`;
                        return (
                          <tr key={key} className="hover:bg-subtle/50">
                            <td className="p-3">
                              <input
                                type="checkbox"
                                checked={Boolean(selectedTaskKeys[key])}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setSelectedTaskKeys((prev) => {
                                    const next = { ...prev };
                                    if (checked) next[key] = { node_id: r.node_id, task_id: r.task_id };
                                    else delete next[key];
                                    return next;
                                  });
                                }}
                              />
                            </td>
                            <td className="p-3">
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-brand-fg">{r.node_name}</span>
                                <span className="font-mono text-ink-muted">#{r.task_id}</span>
                              </div>
                              <div className="font-medium text-ink truncate max-w-xs">{r.task_name}</div>
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              <StatusBadge status={r.task_status || 'unknown'} />
                            </td>
                            <td className="p-3 font-mono">
                              <div className="text-ink font-medium">{r.active_profile_name}</div>
                              <div className="text-[11px] text-ink-muted">{r.active_model}</div>
                            </td>
                            <td className="p-3 font-mono text-ink-secondary">
                              {r.llm_profile_ids.length > 0 ? `[${r.llm_profile_ids.join('→')}]` : '节点默认池'}
                              {r.llm_rotate ? ' · 轮转' : ''}
                              {r.llm_failover_state ? ` (${r.llm_failover_state})` : ''}
                            </td>
                            <td className="p-3 font-mono tabular-nums text-ink-secondary whitespace-nowrap">
                              入 {r.input_tokens.toLocaleString()} / 缓 {r.cache_read_tokens.toLocaleString()} / 出{' '}
                              {r.output_tokens.toLocaleString()}
                            </td>
                            <td className="p-3 text-right whitespace-nowrap">
                              {onOpenSession && (
                                <button
                                  type="button"
                                  onClick={() => onOpenSession(r.node_id, r.task_id)}
                                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                                >
                                  <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 会话
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {filteredTaskRows.length === 0 && (
                        <tr>
                          <td colSpan={7} className="p-12 text-center text-ink-muted">
                            暂无任务记录
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <Sub2ApiPanel
                nodes={nodes}
                onImported={refreshGateway}
                onSyncJobStarted={(job) => {
                  setSyncJob(job);
                }}
                notify={notify}
              />
              {syncJob && (
                <div className="bg-surface border border-line rounded-xl p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-ink">
                      同步进度 ({syncJob.succeeded_nodes}/{syncJob.total_nodes})
                    </span>
                    <StatusBadge status={syncJob.status} />
                  </div>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {(syncJob.nodes || []).map((n) => (
                      <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-ink">{n.node_name}</span>
                          <StatusBadge status={n.status} />
                        </div>
                        {n.error && <div className="text-rose-500 mt-1">{n.error}</div>}
                        {n.log_text && (
                          <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap mt-1">
                            {n.log_text}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Clean Create / Edit Modal (4 core fields + pull models + test latency + collapsible 高级参数) */}
      <Modal
        open={tplOpen}
        onClose={() => setTplOpen(false)}
        title={editingId ? '编辑模型' : '添加模型'}
        fixedHeight="h-[76vh] max-h-[680px]"
        footer={
          <div className="flex flex-nowrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
              <button
                type="button"
                disabled={modalTesting}
                onClick={() =>
                  void testLatencyForForm({
                    form: tplForm,
                    templateId: editingId,
                    setTesting: setModalTesting,
                    setResult: setModalLatency,
                  })
                }
                className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
              >
                {modalTesting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Gauge className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{modalTesting ? '检测中…' : '测试延迟'}</span>
              </button>
              {modalLatency && (
                <div className="min-w-0 flex-1 flex items-center overflow-hidden">
                  {renderLatencyPill(modalLatency)}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setTplOpen(false)}
                className={`h-9 min-w-[68px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              >
                取消
              </button>
              <button
                type="submit"
                form="llm-tpl-form"
                disabled={saving}
                className={`h-9 min-w-[84px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap tabular-nums shrink-0 ${readyNodes.length > 0 ? BTN_SECONDARY : BTN_PRIMARY}`}
              >
                {saving ? '保存中…' : '保存'}
              </button>
              {readyNodes.length > 0 && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={(e) => void handleModalSave(e, true)}
                  className={`h-9 min-w-[116px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                >
                  <Send className="w-3.5 h-3.5 shrink-0" />
                  <span>保存并同步</span>
                </button>
              )}
            </div>
          </div>
        }
      >
        <form id="llm-tpl-form" onSubmit={(e) => void handleModalSave(e, false)} className="space-y-3.5 text-sm">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs text-ink-muted mb-1">API 地址</label>
              <input
                value={tplForm.base_url}
                onChange={(e) => {
                  setTplForm({ ...tplForm, base_url: e.target.value });
                  setModalLatency(null);
                }}
                placeholder={renderBaseUrlPlaceholder(tplForm.format)}
                className={`${INPUT_CLS} font-mono`}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">协议类型 *</label>
              <select
                value={tplForm.format}
                onChange={(e) => {
                  setTplForm({ ...tplForm, format: e.target.value as LLMTemplatePublic['format'] });
                  setModalLatency(null);
                }}
                className={SELECT_CLS}
              >
                <option value="openai">OpenAI 兼容</option>
                <option value="anthropic">Anthropic</option>
                <option value="openai-responses">OpenAI Responses</option>
                <option value="bedrock-gateway">Bedrock</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs text-ink-muted mb-1">
              API 密钥 {editingId ? '（留空保持现有密钥）' : '*'}
            </label>
            <input
              type="password"
              required={!editingId}
              value={tplForm.api_key}
              onChange={(e) => {
                setTplForm({ ...tplForm, api_key: e.target.value });
                setModalLatency(null);
              }}
              placeholder={editingId ? '保持现有密钥' : 'sk-...'}
              className={`${INPUT_CLS} font-mono`}
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs text-ink-muted">模型名称 *</label>
            <div className="flex gap-2">
              <input
                required
                value={tplForm.model}
                onChange={(e) => {
                  setTplForm({ ...tplForm, model: e.target.value });
                  setModalLatency(null);
                }}
                placeholder="输入模型名称，或自动获取"
                className={`${INPUT_CLS} font-mono flex-1`}
              />
              <button
                type="button"
                disabled={modalFetchingModels}
                onClick={() =>
                  void discoverModelsForForm({
                    form: tplForm,
                    templateId: editingId,
                    setFetching: setModalFetchingModels,
                    setModels: (m) => {
                      setModalModels(m);
                      setModalBatchModels([]);
                    },
                    setMeta: setModalFetchMeta,
                    onAutoPick: (m) => setTplForm((prev) => ({ ...prev, model: m })),
                  })
                }
                className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 ${BTN_SECONDARY}`}
              >
                {modalFetchingModels ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Download className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{modalFetchingModels ? '拉取中…' : '拉取模型'}</span>
              </button>
            </div>

            {renderModelPicker({
              models: modalModels,
              query: modalModelQuery,
              setQuery: setModalModelQuery,
              meta: modalFetchMeta,
              selectedModel: tplForm.model,
              onPick: (m) => {
                setTplForm((prev) => ({ ...prev, model: m }));
                setModalLatency(null);
              },
              multiMode: modalMultiMode,
              onToggleMultiMode: () => setModalMultiMode((v) => !v),
              batchModels: modalBatchModels,
              setBatchModels: setModalBatchModels,
              onBatchImport: () =>
                void handleBatchImportModels(modalBatchModels, tplForm, {
                  isModal: true,
                  onClear: () => {
                    setModalBatchModels([]);
                    setModalMultiMode(false);
                  },
                }),
              onClose: () => setModalModels([]),
            })}
          </div>

          <div className="pt-1 border-t border-line">
            <button
              type="button"
              onClick={() => setModalAdvancedParams((v) => !v)}
              className="text-xs text-ink-muted hover:text-ink inline-flex items-center gap-1 py-1"
            >
              {modalAdvancedParams ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              高级参数
            </button>
            {modalAdvancedParams && (
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-ink-muted mb-1">显示名称（可选）</label>
                  <input
                    value={tplForm.name}
                    onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
                    placeholder="默认使用模型名称"
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">代理服务器（可选）</label>
                  <input
                    value={tplForm.proxy}
                    onChange={(e) => setTplForm({ ...tplForm, proxy: e.target.value })}
                    placeholder="http://127.0.0.1:7890"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">优先级</label>
                  <input
                    type="number"
                    value={tplForm.priority}
                    onChange={(e) => setTplForm({ ...tplForm, priority: Number(e.target.value) })}
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">上下文窗口 (K)</label>
                  <input
                    type="number"
                    value={tplForm.context_window_k}
                    onChange={(e) => setTplForm({ ...tplForm, context_window_k: Number(e.target.value) })}
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">最大输出 (max_tokens)</label>
                  <input
                    type="number"
                    value={tplForm.max_tokens}
                    onChange={(e) => setTplForm({ ...tplForm, max_tokens: Number(e.target.value) })}
                    className={INPUT_CLS}
                  />
                </div>
                <div className="flex items-end gap-4 pb-2">
                  <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={tplForm.streaming}
                      onChange={(e) => setTplForm({ ...tplForm, streaming: e.target.checked })}
                    />
                    流式传输
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={tplForm.is_default}
                      onChange={(e) => setTplForm({ ...tplForm, is_default: e.target.checked })}
                    />
                    设为默认
                  </label>
                </div>
              </div>
            )}
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(cleanup)}
        onClose={() => { if (!cleaning) setCleanup(null); }}
        title="清理旧模板"
        footer={
          cleanup ? (
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className={`h-9 min-w-[80px] px-4 inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                disabled={cleaning}
                onClick={() => setCleanup(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="h-9 min-w-[96px] px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-medium inline-flex items-center justify-center whitespace-nowrap shrink-0 disabled:opacity-50"
                disabled={cleaning}
                onClick={() => void confirmCleanup()}
              >
                {cleaning ? '清理中…' : '确认删除'}
              </button>
            </div>
          ) : undefined
        }
      >
        {cleanup && (
          <div className="space-y-4 text-sm">
            <p className="break-all">保留网关 {cleanup.gateway} 下的模板，以下 {cleanup.legacy.length} 个旧模板将被删除：</p>
            <ul className="max-h-64 overflow-y-auto list-disc pl-5 break-all scrollbar-stable">
              {cleanup.legacy.map((template) => (
                <li key={template.id}>{template.name}</li>
              ))}
            </ul>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => void handleDelete()}
        title="删除模型"
        message={`确定删除「${confirmDelete?.name ?? ''}」？此操作不可撤销。`}
        confirmLabel="删除"
        busy={deleting}
        danger
      />
    </div>
  );
};

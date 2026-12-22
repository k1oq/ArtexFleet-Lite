import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FolderSync,
  GripVertical,
  Loader2,
  Maximize2,
  Megaphone,
  MessageSquare,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Server,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, openNodeSessionStream, readApiCache, withTokenQuery } from '../api';
import { AccountPoolPanel } from '../components/AccountPoolPanel';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { CopyButton } from '../components/CopyButton';
import { CredentialGlobalLookupPanel } from '../components/CredentialGlobalLookupPanel';
import { CredentialPoolBadgeProvider } from '../components/CredentialPoolBadgeContext';
import { MarkdownContent } from '../components/MarkdownContent';
import { SafeDeleteTasksModal, type SafeDeleteModalTarget } from '../components/SafeDeleteTasksModal';
import { SlackTokenPanel } from '../components/SlackTokenPanel';
import { StatusBadge } from '../components/StatusBadge';
import { TaskReportDrawer } from '../components/TaskReportDrawer';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import { formatTaskCreatedAt, formatTaskRuntime, taskRuntimeSeconds } from '../taskTime';
import {
  ALWAYS_VISIBLE_PROVIDER_TAB_SET,
  CORE_SUPPLY_GROUP_SET,
  OPENAI_CREDITS_BONUS_NOTICE,
  PURE_SINGLE_KEY_GROUPS,
  SUPPLY_PROVIDER_META,
  SUPPLY_PROVIDER_ORDER,
  assessOpenAiCreditsRisk,
  buildSupplyBatchPayload,
  deduplicateVertexSaCredentials,
  estimateProviderTierAdvice,
  extractPrefixedCredentialParts,
  formatCompactRateLimit,
  formatSupplyLine,
  inferSupplyProviderKey,
  isNonAiMiscCredential,
  isOpenAiCreditsBonusHighRisk,
  parseAwsCredential,
  parseAzureCredential,
  parseVertexCredential,
  type SupplyProviderKey,
} from '../utils/credentialSupplyFormat';
import { isAccountPoolCredential, parseAccountCredential } from '../utils/accountPoolFormat';
import type {
  AgentActivityItem,
  ArchivedSearchItem,
  BroadcastResultItem,
  BroadcastTemplateCategory,
  BroadcastTemplateRecord,
  CanonicalTaskStatus,
  ClusterHighlightsResponse,
  ClusterSummary,
  CredentialRotationPoolStatus,
  LLMTemplatePublic,
  NodePublic,
  PendingScopeItem,
  SessionIndexRecord,
  StatusHookLogRecord,
  StatusHookRuleRecord,
  TaskIntentItem,
  TaskLLMRecordItem,
  TaskLLMStateResponse,
  TemplateAttachmentRecord,
} from '../types';

interface AgentSessionsPageProps {
  isActive?: boolean;
  nodes: NodePublic[];
  cluster: ClusterSummary | null;
  onRefresh: () => Promise<void>;
  llmTemplates?: LLMTemplatePublic[];
  focusTarget: { nodeId: string; taskId?: string } | null;
  onClearFocusTarget: () => void;
  onEnterNodePanel: (node: NodePublic, nextPath?: string) => void;
  onQuickCreateTask?: () => void;
  onOpenProbeModels?: () => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type HubTab = 'chat' | 'highlights' | 'credentials' | 'accounts' | 'slack' | 'archive';

function isSlackTokenCredential(c: {
  kind?: string;
  provider_group?: string;
  secret?: string;
  ai_tag?: { sub_provider?: string };
}): boolean {
  if (c.kind === 'slack_token') return true;
  if ((c.ai_tag?.sub_provider || '').trim().toLowerCase() === 'slack') return true;
  return /^xox[baprs]-[A-Za-z0-9-]{10,}/i.test((c.secret || '').trim());
}
type TaskViewTab = 'chat' | 'llm_records' | 'llm_config' | 'task_intel';
type TaskAction = 'pause' | 'resume' | 'stop';
type TaskSummary = Pick<SessionIndexRecord,
  'node_id' | 'task_id' | 'node_name' | 'task_name' | 'task_status' | 'input_tokens' | 'output_tokens' |
  'task_created_at' | 'task_started_at' | 'task_finished_at' | 'runtime_seconds' | 'needs_human_decision'>;
const actionLabels = { pause: '暂停', resume: '恢复', stop: '停止' };
const DEFAULT_QUICK_PHRASES = [
  '请只读盘点当前所有已获取的核心供货厂商（AWS Bedrock / Claude on AWS、Anthropic、OpenAI、Azure、Google AI Studio、Vertex AI、OpenRouter）真实凭据与免密网关（严禁打码，附 artex-creds JSON 块）',
  '请对比剩余高价值目标的投入产出比，给出继续深挖还是收口换批的明确结论',
  '请汇报当前最接近产出的 Top 3 目标卡点与下一步最小验证方案',
];
const DEFAULT_QUICK_PHRASES_SET = new Set(DEFAULT_QUICK_PHRASES);
const BROADCAST_CATEGORY_ORDER: BroadcastTemplateCategory[] = ['inspect', 'steer', 'harvest', 'wrapup', 'custom'];
const BROADCAST_CATEGORY_META: Record<
  BroadcastTemplateCategory,
  { label: string; dot: string; badge: string }
> = {
  inspect: { label: '巡检', dot: 'bg-sky-500', badge: 'bg-sky-500/10 text-sky-600 dark:text-sky-300 border-sky-500/25' },
  steer: { label: '调整', dot: 'bg-amber-500', badge: 'bg-amber-500/10 text-amber-600 dark:text-amber-300 border-amber-500/25' },
  harvest: { label: '提取', dot: 'bg-emerald-500', badge: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-300 border-emerald-500/25' },
  wrapup: { label: '结单', dot: 'bg-violet-500', badge: 'bg-violet-500/10 text-violet-600 dark:text-violet-300 border-violet-500/25' },
  custom: { label: '自定义', dot: 'bg-slate-400', badge: 'bg-subtle text-ink-secondary border-line' },
};
const statusLabels: Record<string, string> = {
  running: '运行中', paused: '已暂停', completed: '已完成', done: '已完成',
  stopped: '已停止', failed: '失败', timeout: '已超时', queued: '排队中', pending: '等待中',
  any: '任意状态',
};

function canonicalTaskStatus(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'running' || s === 'in_progress' || s === 'active') return 'running';
  if (s === 'done' || s === 'completed' || s === 'success') return 'done';
  if (s === 'paused') return 'paused';
  if (s === 'stopped' || s === 'cancelled' || s === 'canceled') return 'stopped';
  if (s === 'failed' || s === 'error' || s === 'timeout') return 'failed';
  if (s === 'queued' || s === 'pending') return 'queued';
  return s;
}

type SessionChannel =
  | { kind: 'main'; seg?: number }
  | { kind: 'plan' }
  | { kind: 'audit' }
  | { kind: 'intent'; intentId: string; title: string };

function archivedChannel(item: ArchivedSearchItem): SessionChannel {
  if (item.session_key === 'plan') return { kind: 'plan' };
  if (item.session_key.startsWith('intent:')) {
    return { kind: 'intent', intentId: item.session_key.slice(7), title: item.worker };
  }
  const seg = item.session_key.startsWith('main:') ? Number(item.session_key.slice(5)) : item.main_seg;
  return { kind: 'main', seg };
}

function belongsToChannel(item: AgentActivityItem, session: SessionChannel, currentSeg: number): boolean {
  switch (session.kind) {
    case 'audit':
      return ['llm_switch', 'llm_failover', 'intercept_request'].includes(item.kind);
    case 'intent':
      return String(item.intent_id ?? '') === session.intentId;
    case 'plan':
      return item.worker === 'planner';
    case 'main':
      // ARTEX stores the original conversation as segment 0, including legacy NULLs.
      return item.worker === 'mainagent' && Number(item.main_seg ?? 0) === (session.seg ?? currentSeg);
  }
}

const DEFAULT_REPORT_PROMPT =
  '请简要汇报当前任务的进度、已完成事项、阻塞原因和需要人工确认的问题。请隐去敏感信息。';

function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function maskSecretValue(val: string): string {
  if (!val) return '-';
  const s = val.trim();
  if (s.startsWith('{') && (s.includes('"id_token_email"') || s.includes('"antigravity"'))) {
    try {
      const obj = JSON.parse(s) as { id_token_email?: string; email?: string };
      return `antigravity:${obj.id_token_email || obj.email || 'oauth'}`;
    } catch {
      return `antigravity••••••(${s.length} chars)`;
    }
  }
  if (s.startsWith('{') && s.includes('"service_account"')) {
    try {
      const obj = JSON.parse(s) as { project_id?: string; client_email?: string };
      return `vertex-sa:${obj.project_id || 'gcp'} (${obj.client_email || 'service_account'})`;
    } catch {
      return `vertex-sa••••••(${s.length} chars)`;
    }
  }
  const maskToken = (tok: string) =>
    tok.length <= 10 ? '••••••••' : `${tok.slice(0, 6)}••••••${tok.slice(-4)}`;
  // Non-key high-value assets in `other`: gateway|<url>|no-auth, relay|<url>|<key>, or token|<host>|<token>
  if (/^gateway\|https?:\/\//i.test(s)) {
    return s;
  }
  if (/^relay\|https?:\/\//i.test(s)) {
    const [, url = '', tok = ''] = s.split('|');
    return `relay|${url}|${maskToken(tok)}`;
  }
  if (/^token\|[^|]+\|/.test(s)) {
    const [, host = '', tok = ''] = s.split('|');
    return `token|${host}|${maskToken(tok)}`;
  }
  // Composite Azure format: resource|apikey|apiVersion
  if (/^https?:\/\/[^|]+\|[^|]+/.test(s)) {
    const [res = '', key = '', ver = ''] = s.split('|');
    return ver ? `${res}|${maskToken(key)}|${ver}` : `${res}|${maskToken(key)}`;
  }
  // Composite AWS format: AKIA...|SECRET|region or ABSK...|region
  if (/^(?:AKIA|ASIA|ABSK)[A-Za-z0-9+/=_-]+\|/.test(s)) {
    const parts = s.split('|');
    if (parts[0].startsWith('ABSK')) {
      return `${maskToken(parts[0])}|${parts[1] || 'us-east-1'}`;
    }
    const [ak = '', sk = '', reg = 'us-east-1'] = parts;
    return `${maskToken(ak)}|${sk ? maskToken(sk) : '••••'}|${reg}`;
  }
  return maskToken(s);
}

function prettyMaybeJson(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export const AgentSessionsPage: React.FC<AgentSessionsPageProps> = ({
  isActive = true,
  nodes,
  cluster,
  onRefresh,
  llmTemplates = [],
  focusTarget,
  onClearFocusTarget,
  onEnterNodePanel,
  onQuickCreateTask,
  onOpenProbeModels,
  notify,
}) => {
  const [tab, setTab] = useState<HubTab>('chat');
  const [quickPhrases, setQuickPhrases] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('artex_fleet_quick_phrases');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        return parsed.length > 0 ? parsed : DEFAULT_QUICK_PHRASES;
      }
    } catch {
      // ignore corrupted local storage
    }
    return DEFAULT_QUICK_PHRASES;
  });
  const [addingPhrase, setAddingPhrase] = useState(false);
  const [newPhraseInput, setNewPhraseInput] = useState('');

  const saveQuickPhrases = (next: string[]) => {
    setQuickPhrases(next);
    try {
      localStorage.setItem('artex_fleet_quick_phrases', JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  };
  const [indexRows, setSessionsIndex] = useState<SessionIndexRecord[]>(
    () => readApiCache<{ sessions: SessionIndexRecord[] }>('/api/sessions/index?summary=1')?.sessions ?? [],
  );
  const [intel, setIntel] = useState<ClusterHighlightsResponse | null>(
    () => readApiCache<ClusterHighlightsResponse>('/api/sessions/highlights'),
  );
  const [loadingIntel, setLoadingIntel] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [includeWorkersOnArchive, setIncludeWorkersOnArchive] = useState(true);

  // Filters & Layout Preferences
  const [search, setSearch] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sort, setSort] = useState('created-desc');
  const [wideFocus, setWideFocus] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('artex_sessions_wide_focus_v1') === '1';
    } catch {
      return false;
    }
  });
  const [expandedMachines, setExpandedMachines] = useState<Record<string, boolean>>({});
  const [batchSelectOpen, setBatchSelectOpen] = useState(false);
  const [leftFilterOpen, setLeftFilterOpen] = useState(false);
  const [quickPromptsOpen, setQuickPromptsOpen] = useState(false);
  const [machineSortMode, setMachineSortMode] = useState<'custom' | 'running-first' | 'idle-first'>(() => {
    try {
      const saved = window.localStorage.getItem('artex_machine_sort_mode_v1');
      if (saved === 'running-first' || saved === 'idle-first' || saved === 'custom') return saved;
    } catch {
      // ignore storage errors
    }
    return 'custom';
  });
  const [machineCustomOrder, setMachineCustomOrder] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem('artex_machine_custom_order_v1');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
    } catch {
      // ignore storage errors
    }
    return [];
  });
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [dragOverNodeId, setDragOverNodeId] = useState<string | null>(null);

  const toggleWideFocus = useCallback((next?: boolean) => {
    setWideFocus((prev) => {
      const val = typeof next === 'boolean' ? next : !prev;
      try {
        window.localStorage.setItem('artex_sessions_wide_focus_v1', val ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return val;
    });
  }, []);

  const updateMachineSortMode = useCallback((mode: 'custom' | 'running-first' | 'idle-first') => {
    setMachineSortMode(mode);
    try {
      window.localStorage.setItem('artex_machine_sort_mode_v1', mode);
    } catch {
      // ignore storage errors
    }
  }, []);

  const saveMachineCustomOrder = useCallback((order: string[]) => {
    setMachineCustomOrder(order);
    try {
      window.localStorage.setItem('artex_machine_custom_order_v1', JSON.stringify(order));
    } catch {
      // ignore storage errors
    }
  }, []);
  const [now, setNow] = useState(Date.now);
  const [pendingAction, setPendingAction] = useState<TaskAction | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmForceComplete, setConfirmForceComplete] = useState(false);
  const [forceCompleting, setForceCompleting] = useState(false);
  const [confirmDrainClose, setConfirmDrainClose] = useState(false);
  const [drainClosing, setDrainClosing] = useState(false);
  const [drainTimeoutMin, setDrainTimeoutMin] = useState<number>(15);
  const [onlyTables, setOnlyTables] = useState(false);
  // Always display credentials & accounts in plaintext by default per user preference
  const [revealSecrets, setRevealSecrets] = useState<boolean>(true);
  const [collapsedCredGroups, setCollapsedCredGroups] = useState<Record<string, boolean>>({});
  const [credLookupModalOpen, setCredLookupModalOpen] = useState<boolean>(false);
  const [credProbeModalOpen, setCredProbeModalOpen] = useState<boolean>(false);

  const jumpToCredentialSourceSession = useCallback(
    (src: { node_id: string; task_id: string; task_name?: string }) => {
      setTab('chat');
      setExpandedMachines((prev) => ({ ...prev, [src.node_id]: true }));
      if (nodeFilter && nodeFilter !== src.node_id) {
        setNodeFilter('');
      }
      setActiveTask({
        nodeId: src.node_id,
        taskId: src.task_id,
        taskName: src.task_name,
      });
      setTaskViewTab('chat');
    },
    [nodeFilter],
  );
  const [credProviderFilter, setCredProviderFilter] = useState<string>('all');
  const [credReadFilter, setCredReadFilter] = useState<'all' | 'unread' | 'read'>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_read_filter');
      if (saved === 'unread' || saved === 'read' || saved === 'all') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'all';
  });
  const [autoMarkReadOnCopy, setAutoMarkReadOnCopy] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_auto_mark_read_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [hideMockCredentials, setHideMockCredentials] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_mock_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [hideInvalidCredentials, setHideInvalidCredentials] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_invalid_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [hideOpenAiBonusRisk, setHideOpenAiBonusRisk] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_oai_bonus_risk_v1');
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return false;
  });
  const [hideNonAiMisc, setHideNonAiMisc] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_non_ai_misc_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [nonAiMiscDrawerOpen, setNonAiMiscDrawerOpen] = useState<boolean>(false);
  const [expandedMiscGroups, setExpandedMiscGroups] = useState<Record<string, boolean>>({});
  const [azureDomainFilter, setAzureDomainFilter] = useState<'all' | 'compliant' | 'legacy'>(() => {
    try {
      const saved = window.localStorage.getItem('artexfleet_azure_domain_filter');
      if (saved === 'compliant' || saved === 'legacy' || saved === 'all') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'all';
  });
  const [credTierFilter, setCredTierFilter] = useState<'all' | 'paid' | 'low_tier' | 'free' | 'unverified' | 'invalid'>('all');
  const [aiClassifyStatus, setAiClassifyStatus] = useState<ClusterHighlightsResponse['credential_ai_status'] | null>(
    null,
  );
  const [triggeringAiClassify, setTriggeringAiClassify] = useState<boolean>(false);
  const [targetModelsModalOpen, setTargetModelsModalOpen] = useState<boolean>(false);
  const [targetModelsDraft, setTargetModelsDraft] = useState<Record<string, string>>({});
  const [probingCredIds, setProbingCredIds] = useState<Record<string, boolean>>({});
  const [probingGroupKey, setProbingGroupKey] = useState<string | null>(null);
  const [probingSelected, setProbingSelected] = useState<boolean>(false);
  const [credSelectMode, setCredSelectMode] = useState<boolean>(false);
  const [credCopyMode, setCredCopyMode] = useState<'supply' | 'audit'>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_copy_mode_v3');
      if (saved === 'audit' || saved === 'supply') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'supply';
  });
  const [onlySupplyProviders, setOnlySupplyProviders] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_only_core_v3');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return false;
  });
  const [credCopyWithHeaders, setCredCopyWithHeaders] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_copy_with_headers_v2');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [credCopyWithMeta, setCredCopyWithMeta] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_copy_with_meta_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [selectedCredIds, setSelectedCredIds] = useState<Record<string, boolean>>({});
  const [dismissingCredentials, setDismissingCredentials] = useState<boolean>(false);
  const [rotationPoolStatus, setRotationPoolStatus] = useState<CredentialRotationPoolStatus | null>(null);
  const [rotationSubmitting, setRotationSubmitting] = useState<boolean>(false);
  const [syncingRotationPool, setSyncingRotationPool] = useState<boolean>(false);
  const [savingAutoPoolCfg, setSavingAutoPoolCfg] = useState<boolean>(false);
  const [enlistingAutoPool, setEnlistingAutoPool] = useState<boolean>(false);
  const [credVaultMode, setCredVaultMode] = useState<'active' | 'archived'>('active');
  const [archivedCredentials, setArchivedCredentials] = useState<NonNullable<ClusterHighlightsResponse['credentials']>>(
    [],
  );
  const [loadingArchivedCreds, setLoadingArchivedCreds] = useState<boolean>(false);
  const [credLookupQuery, setCredLookupQuery] = useState<string>('');
  const [highlightedCredId, setHighlightedCredId] = useState<string>('');
  const credLookupInputRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightCredTimerRef = useRef<number | null>(null);

  // Custom Session/Credential Collection & Auto-Sync Modal state
  const [collectModalOpen, setCollectModalOpen] = useState<boolean>(false);
  const [collectNodeIds, setCollectNodeIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem('artex_collect_prefs_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { node_ids?: string[] };
        if (Array.isArray(parsed.node_ids)) return parsed.node_ids;
      }
    } catch {
      // ignore storage issues
    }
    return [];
  });
  const [collectIncludeSessions, setCollectIncludeSessions] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('artex_collect_prefs_v1');
      if (raw) return (JSON.parse(raw) as { include_sessions?: boolean }).include_sessions !== false;
    } catch {}
    return true;
  });
  const [collectIncludeCredentials, setCollectIncludeCredentials] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('artex_collect_prefs_v1');
      if (raw) return (JSON.parse(raw) as { include_credentials?: boolean }).include_credentials !== false;
    } catch {}
    return true;
  });
  const [collectRunningOnly, setCollectRunningOnly] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('artex_collect_prefs_v1');
      if (raw) return Boolean((JSON.parse(raw) as { running_only?: boolean }).running_only);
    } catch {}
    return false;
  });
  const [collectSyncSnapshots, setCollectSyncSnapshots] = useState<boolean>(false);
  const [applyToAutoSync, setApplyToAutoSync] = useState<boolean>(false);
  const [autoSyncIntervalDraft, setAutoSyncIntervalDraft] = useState<number>(30);
  const [savingCollectPrefs, setSavingCollectPrefs] = useState<boolean>(false);
  const [lastAutoMarked, setLastAutoMarked] = useState<{
    label: string;
    secrets: string[];
  } | null>(null);
  const [markingHarvested, setMarkingHarvested] = useState<boolean>(false);
  const plaintextBoxRef = useRef<HTMLDivElement | null>(null);

  // Multi-select checkboxes on the left task pane (drives Broadcast Mode, Batch Archive & Safe Delete)
  const [checkedTargets, setCheckedTargets] = useState<
    Record<string, { nodeId: string; taskId: string; label: string }>
  >({});
  const [safeDeleteTargets, setSafeDeleteTargets] = useState<SafeDeleteModalTarget[]>([]);
  const [keepRecentPerNode, setKeepRecentPerNode] = useState<number>(2);

  // Selected active task on the right conversation pane + isolated view tab
  const [activeTask, setActiveTask] = useState<{
    nodeId: string;
    taskId: string;
    taskName?: string;
    initialSession?: SessionChannel;
  } | null>(null);
  const [taskViewTab, setTaskViewTab] = useState<TaskViewTab>('chat');
  const [reportDrawerOpen, setReportDrawerOpen] = useState(false);
  const activeTaskKey = activeTask ? `${activeTask.nodeId}:${activeTask.taskId}` : '';

  useEffect(() => {
    setReportDrawerOpen(false);
  }, [activeTaskKey]);

  // Monotonic request epochs prevent stale async responses from leaking across tasks
  const activeTaskRef = useRef(activeTask);
  const [directoryOwner, setDirectoryOwner] = useState<typeof activeTask>(null);
  const archiveReqRef = useRef(0);
  const hubReqRef = useRef(0);
  const dirReqRef = useRef(0);
  const histReqRef = useRef(0);
  const llmReqRef = useRef(0);
  const llmRecReqRef = useRef(0);
  const taskIntelReqRef = useRef(0);
  const pendingScopeReqRef = useRef(0);

  // Per-task directory + conversation stream state
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState('');
  const [mainSegments, setMainSegments] = useState<Array<{ seq: number; created_at: string }>>([]);
  const [currentMainSeg, setCurrentMainSeg] = useState<number>(0);
  const [intents, setIntents] = useState<TaskIntentItem[]>([]);
  const [taskPendingScopes, setTaskPendingScopes] = useState<PendingScopeItem[]>([]);
  const [loadingTaskPendingScopes, setLoadingTaskPendingScopes] = useState(false);
  const [taskPendingScopesExpanded, setTaskPendingScopesExpanded] = useState(false);
  const [decidingTaskScope, setDecidingTaskScope] = useState(false);
  const [chatRunning, setChatRunning] = useState(false);
  const [activeSession, setActiveSession] = useState<SessionChannel>({ kind: 'main' });
  const [dataSource, setDataSource] = useState<'auto' | 'archive'>('auto');
  const [liveStreamEnabled, setLiveStreamEnabled] = useState(true);
  const [activities, setActivities] = useState<AgentActivityItem[]>([]);
  const [histLoading, setHistLoading] = useState(false);
  const [histSource, setHistSource] = useState<'live' | 'archive'>('live');
  const [earliestCursor, setEarliestCursor] = useState(0);
  const [snapshotCursor, setSnapshotCursor] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [expandedTools, setExpandedTools] = useState<
    Record<number, { open: boolean; detail?: string; loading?: boolean }>
  >({});
  const streamEndRef = useRef<HTMLDivElement>(null);

  // Per-task isolated drafts (switching tasks never carries unsent text/attachments to another task!)
  const [draftTextByTask, setDraftTextByTask] = useState<Record<string, string>>({});
  const [draftAttsByTask, setDraftAttsByTask] = useState<
    Record<string, Array<{ name: string; path: string; size: number }>>
  >({});
  const [broadcastText, setBroadcastText] = useState('');
  const [broadcastAttachments, setBroadcastAttachments] = useState<TemplateAttachmentRecord[]>([]);
  const [uploadingChat, setUploadingChat] = useState(false);
  const [sendingTasks, setSendingTasks] = useState<Record<string, boolean>>({});
  const sendingChat = Boolean(sendingTasks[activeTaskKey]);
  const [broadcastSending, setBroadcastSending] = useState(false);
  const [broadcastResults, setBroadcastResults] = useState<BroadcastResultItem[] | null>(null);
  const [broadcastModalOpen, setBroadcastModalOpen] = useState(false);
  const [broadcastTemplates, setBroadcastTemplates] = useState<BroadcastTemplateRecord[]>([]);
  const [selectedBroadcastTplId, setSelectedBroadcastTplId] = useState('');
  const [broadcastTplNameInput, setBroadcastTplNameInput] = useState('');
  const [broadcastTplCategory, setBroadcastTplCategory] = useState<BroadcastTemplateCategory>('custom');
  const [broadcastTplAutoDelay, setBroadcastTplAutoDelay] = useState<number>(0);
  const [broadcastTplIsDefault, setBroadcastTplIsDefault] = useState(false);
  const [broadcastCategoryFilter, setBroadcastCategoryFilter] = useState<'all' | BroadcastTemplateCategory>('all');
  const [editingBroadcastTpl, setEditingBroadcastTpl] = useState<'edit' | 'new' | false>(false);
  const [savingBroadcastTpl, setSavingBroadcastTpl] = useState(false);
  const [loadingBroadcastPresets, setLoadingBroadcastPresets] = useState(false);
  const delayedCollectTimerRef = useRef<number | null>(null);

  // Task Status Transition Auto-Prompt Hooks state
  const [statusHooksModalOpen, setStatusHooksModalOpen] = useState(false);
  const [statusHookRules, setStatusHookRules] = useState<StatusHookRuleRecord[]>([]);
  const [statusHookLogs, setStatusHookLogs] = useState<StatusHookLogRecord[]>([]);
  const [selectedHookId, setSelectedHookId] = useState<string>('hook-running-to-done');
  const [hookDraftName, setHookDraftName] = useState('');
  const [hookDraftFrom, setHookDraftFrom] = useState<CanonicalTaskStatus>('running');
  const [hookDraftTo, setHookDraftTo] = useState<Exclude<CanonicalTaskStatus, 'any'>>('done');
  const [hookDraftEnabled, setHookDraftEnabled] = useState(false);
  const [hookDraftPrompt, setHookDraftPrompt] = useState('');
  const [hookDraftAutoCollect, setHookDraftAutoCollect] = useState(true);
  const [hookDraftSkipManual, setHookDraftSkipManual] = useState(true);
  const [savingHookRule, setSavingHookRule] = useState(false);
  const [creatingCustomHook, setCreatingCustomHook] = useState(false);
  const chatFileRef = useRef<HTMLInputElement>(null);
  const broadcastFileRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Per-task isolated LLM config & raw LLM call records
  const [taskLlm, setTaskLlm] = useState<TaskLLMStateResponse | null>(null);
  const [taskLlmLoading, setTaskLlmLoading] = useState(false);
  const [taskLlmError, setTaskLlmError] = useState('');
  const [editProfileIds, setEditProfileIds] = useState<number[]>([]);
  const [editActiveProfileId, setEditActiveProfileId] = useState<number>(0);
  const [editRotate, setEditRotate] = useState(true);
  const [selectedFleetTplIds, setSelectedFleetTplIds] = useState<string[]>([]);
  const [savingTaskLlm, setSavingTaskLlm] = useState(false);

  const [llmRecords, setLlmRecords] = useState<TaskLLMRecordItem[]>([]);
  const [llmRecordsTotal, setLlmRecordsTotal] = useState(0);
  const [llmRecLoading, setLlmRecLoading] = useState(false);
  const [llmRecError, setLlmRecError] = useState('');
  const [llmRecSessionFilter, setLlmRecSessionFilter] = useState('');
  const [llmRecModelFilter, setLlmRecModelFilter] = useState('');
  const [llmRecPage, setLlmRecPage] = useState(0);
  const [expandedLlmRecords, setExpandedLlmRecords] = useState<
    Record<number, { open: boolean; loading?: boolean; detail?: TaskLLMRecordItem; error?: string }>
  >({});
  const [clearLlmRecConfirmOpen, setClearLlmRecConfirmOpen] = useState(false);
  const [clearingLlmRecs, setClearingLlmRecs] = useState(false);

  // Per-task isolated intel (outcomes + credentials)
  const [taskIntel, setTaskIntel] = useState<ClusterHighlightsResponse | null>(null);
  const [taskIntelLoading, setTaskIntelLoading] = useState(false);

  // Archive Search
  const [archiveQuery, setArchiveQuery] = useState('');
  const [onlyActiveTaskArchive, setOnlyActiveTaskArchive] = useState(false);
  const [archiveResults, setArchiveResults] = useState<ArchivedSearchItem[]>([]);
  const [searchingArchive, setSearchingArchive] = useState(false);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const chatText = activeTaskKey ? draftTextByTask[activeTaskKey] || '' : '';
  const chatAttachments = useMemo(
    () => (activeTaskKey ? draftAttsByTask[activeTaskKey] || [] : []),
    [activeTaskKey, draftAttsByTask],
  );

  const setActiveChatText = (value: string) => {
    if (!activeTaskKey) return;
    setDraftTextByTask((prev) => ({ ...prev, [activeTaskKey]: value }));
  };

  const indexReq = useRef(0);
  const refreshIndex = useCallback(async () => {
    const req = ++indexReq.current;
    try {
      const result = await apiFetch<{ sessions: SessionIndexRecord[] }>('/api/sessions/index?summary=1');
      if (indexReq.current === req) setSessionsIndex(result.sessions || []);
    } catch {
      // Preserve the last successful snapshot while the panel is unavailable.
    }
  }, []);

  useEffect(() => {
    void apiFetch<{ templates: BroadcastTemplateRecord[] }>('/api/sessions/broadcast-templates')
      .then((res) => {
        const list = res.templates || [];
        setBroadcastTemplates(list);
        const def = list.find((t) => t.is_default) || list[0];
        if (def) {
          setSelectedBroadcastTplId(def.id);
          setBroadcastTplCategory(def.category || 'custom');
          setBroadcastTplAutoDelay(Number(def.auto_collect_delay_sec || 0));
          setBroadcastText((cur) => cur || def.content);
        }
      })
      .catch(() => {});
    void apiFetch<{ rules: StatusHookRuleRecord[]; logs: StatusHookLogRecord[] }>('/api/sessions/status-hooks')
      .then((res) => {
        const list = res.rules || [];
        setStatusHookRules(list);
        setStatusHookLogs(res.logs || []);
      })
      .catch(() => {});
    return () => {
      if (delayedCollectTimerRef.current !== null) {
        window.clearTimeout(delayedCollectTimerRef.current);
        delayedCollectTimerRef.current = null;
      }
      indexReq.current++;
    };
  }, []);

  useEffect(() => {
    if (!isActive) return;
    setNow(Date.now());
    void refreshIndex();
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (!document.hidden) void refreshIndex();
    }, 15000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isActive, refreshIndex]);

  const loadHubData = useCallback(async () => {
    const reqId = ++hubReqRef.current;
    setLoadingIntel(true);
    try {
      const [hlOutcome, rotOutcome] = await Promise.allSettled([
        apiFetch<ClusterHighlightsResponse>('/api/sessions/highlights'),
        apiFetch<CredentialRotationPoolStatus>('/api/sessions/credentials/rotation-pool'),
      ]);
      if (hubReqRef.current !== reqId) return;
      if (hlOutcome.status === 'fulfilled') {
        const hlRes = hlOutcome.value;
        setIntel(hlRes);
        if (hlRes.credential_ai_status) {
          setAiClassifyStatus(hlRes.credential_ai_status);
        }
      }
      if (rotOutcome.status === 'fulfilled') {
        setRotationPoolStatus(rotOutcome.value);
      }
    } catch {
      // preserve existing state on transient error
    } finally {
      if (hubReqRef.current === reqId) setLoadingIntel(false);
    }
  }, []);

  const refreshHub = useRef(loadHubData);
  useEffect(() => {
    refreshHub.current = loadHubData;
    void loadHubData();
    return () => {
      hubReqRef.current++;
    };
  }, [loadHubData]);

  useEffect(() => {
    if (!focusTarget) return;
    setNodeFilter(focusTarget.taskId ? '' : focusTarget.nodeId);
    if (focusTarget.taskId) {
      setActiveTask({ nodeId: focusTarget.nodeId, taskId: focusTarget.taskId });
      setTaskViewTab('chat');
    }
    setTab('chat');
    onClearFocusTarget();
  }, [focusTarget, onClearFocusTarget]);

  const snapshots = useMemo(() => new Map(cluster?.snapshots.map((s) => [s.node_id, s])), [cluster]);
  // A node snapshot may arrive before the next session collection. Use the
  // freshest status consistently in the header, task list and machine strip.
  const taskSummaries = useMemo(() => {
    const index = new Map(indexRows.map((s) => [`${s.node_id}:${s.task_id}`, s]));
    const summaries = new Map<string, TaskSummary>(index);
    for (const task of cluster?.tasks || []) {
      const nodeId = String(task._node_id || '');
      const taskId = String(task.id ?? task.task_id ?? '');
      if (!taskId || !nodeId) continue;
      const key = `${nodeId}:${taskId}`;
      const session = index.get(key);
      const snapshot = snapshots.get(nodeId);
      if (session && (!snapshot || snapshot.sync_error || Date.parse(snapshot.synced_at) <= Date.parse(session.collected_at))) continue;
      const status = String(task.status || session?.task_status || 'unknown').toLowerCase();
      const tokens = task.tokens as { input_tokens?: number; output_tokens?: number } | undefined;
      summaries.set(key, {
        node_id: nodeId,
        task_id: taskId,
        node_name: String(task._node_name || session?.node_name || nodeId),
        task_name: String(task.name || session?.task_name || task.description || '未命名任务'),
        task_status: status,
        task_created_at: String(task.task_created_at || task.created_at || session?.task_created_at || ''),
        task_started_at: String(task.task_started_at || task.started_at || session?.task_started_at || ''),
        task_finished_at: String(task.task_finished_at || task.finished_at || task.completed_at || task.updated_at || ''),
        runtime_seconds: Number(task.runtime_seconds ?? session?.runtime_seconds ?? 0),
        input_tokens: Number(tokens?.input_tokens ?? task.input_tokens ?? session?.input_tokens ?? 0),
        output_tokens: Number(tokens?.output_tokens ?? task.output_tokens ?? session?.output_tokens ?? 0),
        needs_human_decision: Boolean(session?.needs_human_decision && ['running', 'paused'].includes(status)),
      });
    }
    return summaries;
  }, [cluster, snapshots, indexRows]);

  const sessionsIndex = useMemo(() => indexRows.map((s) => ({
    ...s, ...taskSummaries.get(`${s.node_id}:${s.task_id}`),
  })), [indexRows, taskSummaries]);

  const hasTaskAttention = useCallback((s: {
    task_status?: string;
    needs_human_decision?: boolean;
    last_activity_summary?: string;
  }): boolean => {
    if (canonicalTaskStatus(s.task_status || '') === 'failed') return true;
    if (s.needs_human_decision) return true;
    const sum = s.last_activity_summary || '';
    return /验收失败|没有落地成果|无落地成果|基本都没有|主 Agent 出错|error:\s*status\s*[45]\d\d/i.test(sum);
  }, []);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = sessionsIndex.filter((s) => {
      if (nodeFilter && s.node_id !== nodeFilter) return false;
      if (statusFilter && canonicalTaskStatus(s.task_status) !== statusFilter) return false;
      if (!q) return true;
      return (
        s.node_name.toLowerCase().includes(q) ||
        s.task_name.toLowerCase().includes(q) ||
        s.task_id.toLowerCase().includes(q) ||
        s.last_activity_summary.toLowerCase().includes(q)
      );
    });
    const effectiveSort = sort === 'node' ? 'created-desc' : sort;
    const direction = effectiveSort.endsWith('asc') ? 1 : -1;
    return rows.map((row) => ({
      row,
      value: effectiveSort.startsWith('created') ? Date.parse(row.task_created_at || '') : taskRuntimeSeconds(row, now),
    })).sort(({ value: a }, { value: b }) => {
      if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
      if (!Number.isFinite(b)) return -1;
      return direction * (a - b);
    }).map(({ row }) => row);
  }, [sessionsIndex, nodeFilter, statusFilter, search, sort, now]);

  useEffect(() => {
    if (!activeTask && filteredSessions.length > 0) {
      const first = filteredSessions[0];
      setActiveTask({ nodeId: first.node_id, taskId: first.task_id, taskName: first.task_name });
    }
  }, [activeTask, filteredSessions]);

  const persistCollectPrefs = (next: {
    node_ids: string[];
    include_sessions: boolean;
    include_credentials: boolean;
    running_only: boolean;
  }) => {
    try {
      window.localStorage.setItem('artex_collect_prefs_v1', JSON.stringify(next));
    } catch {
      // ignore storage issues
    }
  };

  const handleCollectAll = async (overrideOpts?: {
    nodeIds?: string[];
    includeSessions?: boolean;
    includeCredentials?: boolean;
    includeSnapshots?: boolean;
    runningOnly?: boolean;
  }) => {
    setCollecting(true);
    try {
      const effectiveNodeIds =
        overrideOpts?.nodeIds !== undefined
          ? overrideOpts.nodeIds
          : collectNodeIds.length > 0
            ? collectNodeIds
            : nodeFilter
              ? [nodeFilter]
              : [];
      const incSessions = overrideOpts?.includeSessions ?? collectIncludeSessions;
      const incCreds = overrideOpts?.includeCredentials ?? collectIncludeCredentials;
      const incSnaps = overrideOpts?.includeSnapshots ?? collectSyncSnapshots;
      const runOnly = overrideOpts?.runningOnly ?? collectRunningOnly;

      const res = await apiFetch<{
        collected: number;
        errors: Array<{ node_name: string; error: string }>;
      }>('/api/sessions/collect', {
        method: 'POST',
        body: JSON.stringify({
          node_ids: effectiveNodeIds.length > 0 ? effectiveNodeIds : undefined,
          include_sessions: incSessions,
          include_credentials: incCreds,
          include_snapshots: incSnaps,
          running_only: runOnly,
        }),
      });
      await Promise.all([refreshIndex(), refreshHub.current()]);
      const scopeHint =
        effectiveNodeIds.length > 0 ? `（指定 ${effectiveNodeIds.length}/${nodes.length} 台机器）` : '';
      notify(
        res.errors.length > 0 && res.collected === 0 ? 'error' : 'success',
        `已同步 ${res.collected} 个任务会话${incCreds ? '与新凭据' : ''}${scopeHint}${
          res.errors.length > 0 ? `，${res.errors.length} 台异常` : ''
        }`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCollecting(false);
    }
  };

  const handleSaveCollectAndOptionalAutoSync = async (runNow: boolean) => {
    setSavingCollectPrefs(true);
    try {
      const validIds = collectNodeIds.filter((id) => nodes.some((n) => n.id === id));
      persistCollectPrefs({
        node_ids: validIds,
        include_sessions: collectIncludeSessions,
        include_credentials: collectIncludeCredentials,
        running_only: collectRunningOnly,
      });
      if (applyToAutoSync) {
        await apiFetch('/api/settings/fleet', {
          method: 'PUT',
          body: JSON.stringify({
            auto_sync_enabled: true,
            auto_sync_interval_sec: Math.max(10, Math.min(3600, Math.round(Number(autoSyncIntervalDraft) || 30))),
            auto_sync_scope: {
              node_ids: validIds,
              sync_sessions: collectIncludeSessions,
              sync_credentials: collectIncludeCredentials,
              sync_snapshots: collectSyncSnapshots || cluster?.auto_sync?.scope?.sync_snapshots !== false,
            },
          }),
        });
        await onRefresh();
      }
      setCollectModalOpen(false);
      if (runNow) {
        await handleCollectAll({
          nodeIds: validIds,
          includeSessions: collectIncludeSessions,
          includeCredentials: collectIncludeCredentials,
          includeSnapshots: collectSyncSnapshots,
          runningOnly: collectRunningOnly,
        });
      } else {
        notify('success', applyToAutoSync ? '已保存收集偏好并同步更新后台自动巡检范围' : '已保存自定义收集范围偏好');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCollectPrefs(false);
    }
  };

  const loadDirectory = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++dirReqRef.current;

    setDirLoading(true);
    setDirError('');
    try {
      const res = await apiFetch<{
        main_sessions: Array<{ seq: number; created_at: string }>;
        current_main_seg: number;
        intents: TaskIntentItem[];
        chat_running: boolean;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/sessions`);
      if (dirReqRef.current !== reqId) return;
      setMainSegments(res.main_sessions || []);
      const curSeg = Number(res.current_main_seg || 0);
      setCurrentMainSeg(curSeg);
      setIntents(res.intents || []);
      setChatRunning(Boolean(res.chat_running));
    } catch (err) {
      if (dirReqRef.current !== reqId) return;
      setDirError(err instanceof Error ? err.message : String(err));
      setMainSegments([]);
      setIntents([]);
    } finally {
      if (dirReqRef.current === reqId) {
        setDirLoading(false);
        setDirectoryOwner(activeTaskRef.current);
      }
    }
  }, []);

  const loadTaskLlm = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++llmReqRef.current;

    setTaskLlmLoading(true);
    setTaskLlmError('');
    try {
      const res = await apiFetch<TaskLLMStateResponse>(
        `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/llm`,
      );
      if (llmReqRef.current !== reqId) return;
      setTaskLlm(res);
      setEditProfileIds(res.llm_profile_ids || []);
      setEditActiveProfileId(res.active_llm_profile_id || 0);
      setEditRotate(res.llm_rotate);
    } catch (err) {
      if (llmReqRef.current !== reqId) return;
      setTaskLlmError(err instanceof Error ? err.message : String(err));
      setTaskLlm(null);
    } finally {
      if (llmReqRef.current === reqId) {
        setTaskLlmLoading(false);
      }
    }
  }, []);

  const loadLlmRecords = useCallback(
    async (
      nodeId: string,
      taskId: string,
    ) => {
      const reqId = ++llmRecReqRef.current;

      const s = llmRecSessionFilter;
      const m = llmRecModelFilter;
      const p = llmRecPage;
      setLlmRecLoading(true);
      setLlmRecError('');
      try {
        const qs = new URLSearchParams({ page: String(p), size: '30' });
        if (s.trim()) qs.set('session', s.trim());
        if (m.trim()) qs.set('model', m.trim());
        const res = await apiFetch<{ records: TaskLLMRecordItem[]; total: number }>(
          `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/llm-records?${qs.toString()}`,
        );
        if (llmRecReqRef.current !== reqId) return;
        setLlmRecords(res.records || []);
        setLlmRecordsTotal(res.total || 0);
      } catch (err) {
        if (llmRecReqRef.current !== reqId) return;
        setLlmRecError(err instanceof Error ? err.message : String(err));
        setLlmRecords([]);
        setLlmRecordsTotal(0);
      } finally {
        if (llmRecReqRef.current === reqId) {
          setLlmRecLoading(false);
        }
      }
    },
    [llmRecSessionFilter, llmRecModelFilter, llmRecPage],
  );

  const loadTaskIntel = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++taskIntelReqRef.current;

    setTaskIntelLoading(true);
    try {
      const res = await apiFetch<ClusterHighlightsResponse>(
        `/api/sessions/highlights?node_id=${encodeURIComponent(nodeId)}&task_id=${encodeURIComponent(taskId)}`,
      );
      if (taskIntelReqRef.current !== reqId) return;
      setTaskIntel(res);
    } catch {
      if (taskIntelReqRef.current !== reqId) return;
      setTaskIntel(null);
    } finally {
      if (taskIntelReqRef.current === reqId) {
        setTaskIntelLoading(false);
      }
    }
  }, []);

  const loadTaskPendingScopes = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++pendingScopeReqRef.current;
    setLoadingTaskPendingScopes(true);
    try {
      const res = await apiFetch<{ items: PendingScopeItem[] }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/pending-scopes`,
      );
      if (pendingScopeReqRef.current !== reqId) return;
      setTaskPendingScopes(Array.isArray(res.items) ? res.items : []);
    } catch {
      if (pendingScopeReqRef.current !== reqId) return;
      setTaskPendingScopes([]);
    } finally {
      if (pendingScopeReqRef.current === reqId) {
        setLoadingTaskPendingScopes(false);
      }
    }
  }, []);

  const handleApproveAllActiveTaskScopes = async () => {
    if (!activeTask || taskPendingScopes.length === 0) return;
    setDecidingTaskScope(true);
    try {
      const res = await apiFetch<{ decided: number; failed: number }>('/api/intercepts/pending-scopes/batch-decide', {
        method: 'POST',
        body: JSON.stringify({
          approve_all_tasks: [{ node_id: activeTask.nodeId, task_id: activeTask.taskId }],
        }),
      });
      notify(
        'success',
        `已一键批准 ${res.decided} 条待授权测试范围${res.failed > 0 ? `（失败 ${res.failed} 条）` : ''}`,
      );
      await loadTaskPendingScopes(activeTask.nodeId, activeTask.taskId);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingTaskScope(false);
    }
  };

  const handleDecideSingleTaskScope = async (sc: PendingScopeItem, action: 'approve' | 'dismiss') => {
    if (!activeTask) return;
    setDecidingTaskScope(true);
    try {
      await apiFetch('/api/intercepts/pending-scopes/decide', {
        method: 'POST',
        body: JSON.stringify({
          node_id: activeTask.nodeId,
          pending_scope_id: sc.id,
          task_id: activeTask.taskId,
          value: sc.value,
          action,
        }),
      });
      notify('success', `已${action === 'approve' ? '批准扩域' : '忽略'} ${sc.value}`);
      setTaskPendingScopes((prev) => prev.filter((it) => it.id !== sc.id));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingTaskScope(false);
    }
  };

  useLayoutEffect(() => {
    if (!activeTask) return;
    activeTaskRef.current = activeTask;
    setDirectoryOwner(null);
    setTaskViewTab('chat');
    setConfirmStop(false);
    setActiveSession(activeTask.initialSession ?? { kind: 'main' });
    setActivities([]);
    setMainSegments([]);
    setCurrentMainSeg(0);
    setIntents([]);
    setTaskPendingScopes([]);
    setTaskPendingScopesExpanded(false);
    setChatRunning(false);
    setDirError('');
    setSnapshotCursor(0);
    setEarliestCursor(0);
    setHasMore(false);
    setExpandedTools({});

    setTaskLlm(null);
    setTaskLlmError('');
    setEditProfileIds([]);
    setEditActiveProfileId(0);
    setSelectedFleetTplIds([]);
    setLlmRecords([]);
    setLlmRecordsTotal(0);
    setLlmRecError('');
    setLlmRecSessionFilter('');
    setLlmRecModelFilter('');
    setLlmRecPage(0);
    setExpandedLlmRecords({});
    setSavingTaskLlm(false);
    setClearingLlmRecs(false);
    setClearLlmRecConfirmOpen(false);
    setLlmRecLoading(false);
    setTaskIntelLoading(false);
    setTaskIntel(null);

    void loadDirectory(activeTask.nodeId, activeTask.taskId);
    void loadTaskLlm(activeTask.nodeId, activeTask.taskId);
    void loadTaskPendingScopes(activeTask.nodeId, activeTask.taskId);
    return () => {
      activeTaskRef.current = null;
      dirReqRef.current++;
      llmReqRef.current++;
      llmRecReqRef.current++;
      taskIntelReqRef.current++;
      pendingScopeReqRef.current++;
    };
  }, [activeTask, loadDirectory, loadTaskLlm, loadTaskPendingScopes]);

  const sessionQueryKey = useMemo(() => {
    if (activeSession.kind === 'plan') return 'plan';
    if (activeSession.kind === 'audit') return 'audit';
    if (activeSession.kind === 'intent') return `intent:${activeSession.intentId}`;
    return `main:${activeSession.seg ?? currentMainSeg}`;
  }, [activeSession, currentMainSeg]);

  // Identity changes even on A → B → A. Late actions cannot start a history
  // reload for a previous view or subscribe with another task's cursor.
  const historyView = useMemo(() => {
    if (!activeTask || directoryOwner !== activeTask || tab !== 'chat') return null;
    return { task: activeTask, session: sessionQueryKey, source: dataSource };
  }, [activeTask, directoryOwner, tab, sessionQueryKey, dataSource]);
  const currentView = useRef(historyView);
  const [loadedView, setLoadedView] = useState<typeof historyView>(null);

  const loadHistory = useCallback(
    async (before = 0, appendOlder = false) => {
      if (!historyView || currentView.current !== historyView) return;
      const { task: activeTask } = historyView;
      const reqId = ++histReqRef.current;
      if (!appendOlder) {
        setLoadedView(null);
        setHasMore(false);
        setActivities([]);
        setSnapshotCursor(0);
        setEarliestCursor(0);
      }
      setHistLoading(true);
      try {
        const qs = new URLSearchParams({
          session: historyView.session,
          limit: '200',
          source: historyView.source,
        });
        if (before > 0) qs.set('before', String(before));
        const res = await apiFetch<{
          source: 'live' | 'archive';
          items: AgentActivityItem[];
          snapshot_cursor: number;
          earliest_cursor: number;
          has_more: boolean;
        }>(
          `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/sessions/history?${qs.toString()}`,
        );
        if (histReqRef.current !== reqId) return;
        setHistSource(res.source);
        setHasMore(Boolean(res.has_more));
        setEarliestCursor(res.earliest_cursor || 0);
        if (!appendOlder) {
          setSnapshotCursor(res.snapshot_cursor || 0);
          setActivities(res.items || []);
          setLoadedView(historyView);
          window.setTimeout(() => {
            if (currentView.current === historyView) streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        } else {
          setActivities((prev) => {
            const seen = new Set(prev.map((a) => a.seq));
            const older = (res.items || []).filter((a) => !seen.has(a.seq));
            return [...older, ...prev];
          });
        }
      } catch (err) {
        if (histReqRef.current !== reqId) return;
        if (!appendOlder) {
          setActivities([]);
        }
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        if (histReqRef.current === reqId) {
          setHistLoading(false);
        }
      }
    },
    [historyView, notify],
  );

  useLayoutEffect(() => {
    currentView.current = historyView;
    setExpandedTools({});
    setLoadedView(null);
    if (historyView) void loadHistory();
    return () => {
      currentView.current = null;
      histReqRef.current++;
    };
  }, [historyView, loadHistory]);

  useEffect(() => {
    if (!activeTask) return;
    if (taskViewTab === 'llm_records') {
      void loadLlmRecords(activeTask.nodeId, activeTask.taskId);
    } else if (taskViewTab === 'task_intel') {
      void loadTaskIntel(activeTask.nodeId, activeTask.taskId);
    }
  }, [activeTask, taskViewTab, loadLlmRecords, loadTaskIntel]);

  useEffect(() => {
    if (!isActive || !historyView || loadedView !== historyView || !liveStreamEnabled || histSource !== 'live') return;
    let closed = false;
    const { nodeId, taskId } = historyView.task;
    const close = openNodeSessionStream(nodeId, taskId, snapshotCursor, (incoming) => {
      if (closed || currentView.current !== historyView) return;
      if (incoming.task_id != null && String(incoming.task_id) !== taskId) return;
      if (!belongsToChannel(incoming, activeSession, currentMainSeg)) return;
      setActivities((prev) => (prev.some((a) => a.seq === incoming.seq) ? prev : [...prev, incoming]));
      if (activeSession.kind === 'main') {
        if (incoming.kind === 'thinking' || incoming.kind === 'tool_use' || incoming.kind === 'tool_result') {
          setChatRunning(true);
        } else if (incoming.kind === 'result' || incoming.kind === 'text') {
          setChatRunning(false);
        }
      }
    });
    return () => {
      closed = true;
      close();
    };
  }, [isActive, historyView, loadedView, liveStreamEnabled, histSource, snapshotCursor, activeSession, currentMainSeg]);

  // Keep chatRunning synced with live ARTEX chat/status while a main-agent turn is active
  useEffect(() => {
    if (!isActive || !chatRunning || !activeTask) return;
    let cancelled = false;
    const { nodeId, taskId } = activeTask;
    const timer = window.setInterval(async () => {
      if (cancelled || document.hidden || activeTaskRef.current !== activeTask) return;
      try {
        const res = await apiFetch<{ chat_running?: boolean }>(
          `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/sessions`,
        );
        if (cancelled || activeTaskRef.current !== activeTask) return;
        if (res && typeof res.chat_running === 'boolean' && !res.chat_running) {
          setChatRunning(false);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 4500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isActive, chatRunning, activeTask]);

  const toggleToolDetail = async (act: AgentActivityItem) => {
    const cur = expandedTools[act.seq];
    if (cur?.open) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: false } }));
      return;
    }
    if (cur?.loading) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: true } }));
      return;
    }
    if (act.detail || cur?.detail !== undefined || !activeTask) {
      setExpandedTools((prev) => ({
        ...prev,
        [act.seq]: { open: true, detail: cur?.detail ?? act.detail ?? '' },
      }));
      return;
    }
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, loading: true } }));
    let detail: string;
    try {
      const res = await apiFetch<{ detail: string }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/activity/${act.seq}`,
      );
      detail = res.detail || '(无详情)';
    } catch {
      detail = '(详情加载失败)';
    }
    if (currentView.current !== historyView) return;
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: prev[act.seq]?.open ?? false, detail } }));
  };

  const toggleLlmRecordDetail = async (rec: TaskLLMRecordItem) => {
    const cur = expandedLlmRecords[rec.id];
    if (cur?.open) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { ...cur, open: false } }));
      return;
    }
    if (cur?.loading) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { ...cur, open: true } }));
      return;
    }
    if (cur?.detail || !activeTask) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { open: true, detail: cur?.detail ?? rec } }));
      return;
    }
    setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { open: true, loading: true } }));
    let result: { detail?: TaskLLMRecordItem; error?: string };
    try {
      const res = await apiFetch<{ record: TaskLLMRecordItem }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/llm-records/${rec.id}`,
      );
      result = { detail: res.record };
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) };
    }
    if (activeTaskRef.current !== activeTask) return;
    setExpandedLlmRecords((prev) => {
      const entry = prev[rec.id];
      if (!entry?.loading) return prev;
      return { ...prev, [rec.id]: { open: entry.open, ...result } };
    });
  };

  const handleSaveTaskLlm = async (opts: { resetDefault?: boolean; useFleetTemplates?: boolean } = {}) => {
    if (!activeTask) return;
    const targetTaskId = activeTask.taskId;
    setSavingTaskLlm(true);
    try {
      const body: Record<string, unknown> = opts.resetDefault
        ? { llm_profile_ids: [], llm_rotate: editRotate }
        : opts.useFleetTemplates
          ? {
              llm_template_ids: selectedFleetTplIds,
              llm_rotate: editRotate,
              auto_sync_missing_llm: true,
            }
          : {
              llm_profile_ids: editProfileIds,
              active_llm_profile_id: editActiveProfileId > 0 ? editActiveProfileId : undefined,
              llm_rotate: editRotate,
            };
      const updated = await apiFetch<TaskLLMStateResponse>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(targetTaskId)}/llm`,
        { method: 'PUT', body: JSON.stringify(body) },
      );
      if (activeTaskRef.current !== activeTask) return;
      llmReqRef.current++;
      setTaskLlmLoading(false);
      setTaskLlmError('');
      setTaskLlm(updated);
      setEditProfileIds(updated.llm_profile_ids || []);
      setEditActiveProfileId(updated.active_llm_profile_id || 0);
      setEditRotate(updated.llm_rotate);
      if (opts.useFleetTemplates) setSelectedFleetTplIds([]);
      notify(
        'success',
        opts.resetDefault
          ? `任务 #${targetTaskId} 已恢复使用节点默认 LLM 池`
          : `已更新任务 #${targetTaskId} 独立 LLM 模型配置`,
      );
    } catch (err) {
      if (activeTaskRef.current === activeTask) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeTaskRef.current === activeTask) setSavingTaskLlm(false);
    }
  };

  const handleClearTaskLlmRecords = async () => {
    if (!activeTask) return;
    const targetTaskId = activeTask.taskId;
    setClearingLlmRecs(true);
    try {
      const res = await apiFetch<{ deleted: number }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(targetTaskId)}/llm-records`,
        { method: 'DELETE' },
      );
      if (activeTaskRef.current !== activeTask) return;
      llmRecReqRef.current++;
      setLlmRecLoading(false);
      setLlmRecPage(0);
      setClearLlmRecConfirmOpen(false);
      setLlmRecords([]);
      setLlmRecordsTotal(0);
      setExpandedLlmRecords({});
      notify('success', `已清空任务 #${targetTaskId} 的 ${res.deleted} 条 LLM 会话记录`);
    } catch (err) {
      if (activeTaskRef.current === activeTask) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeTaskRef.current === activeTask) setClearingLlmRecs(false);
    }
  };

  const handleUploadChatFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !activeTask) return;
    const key = `${activeTask.nodeId}:${activeTask.taskId}`;
    setUploadingChat(true);
    try {
      const selectedFiles = Array.from(files);
      for (const f of selectedFiles) {
        const res = await apiUploadRawFile<{ attachments: Array<{ name: string; path: string; size: number }> }>(
          `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat/upload`,
          f,
        );
        setDraftAttsByTask((prev) => ({
          ...prev,
          [key]: [...(prev[key] || []), ...(res.attachments || [])],
        }));
      }
      notify('success', `任务 #${activeTask.taskId} 已上传 ${selectedFiles.length} 个文件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingChat(false);
      if (chatFileRef.current) chatFileRef.current.value = '';
    }
  };

  const handleUploadBroadcastFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadingChat(true);
    try {
      const selectedFiles = Array.from(files);
      for (const f of selectedFiles) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          '/api/attachments/upload',
          f,
        );
        setBroadcastAttachments((prev) => [...prev, res.attachment]);
      }
      notify('success', `已上传 ${selectedFiles.length} 个群发公共附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingChat(false);
      if (broadcastFileRef.current) broadcastFileRef.current.value = '';
    }
  };

  const handleSendSingleChat = async () => {
    if (!activeTask || !historyView || sendingChat || uploadingChat || (!chatText.trim() && !chatAttachments.length)) return;
    const sendKey = activeTaskKey;
    const targetTask = activeTask;
    setSendingTasks((prev) => ({ ...prev, [sendKey]: true }));
    try {
      const seg = activeSession.kind === 'main' ? activeSession.seg ?? currentMainSeg : undefined;
      const res = await apiFetch<{ reply?: string; mode?: string }>(
        `/api/nodes/${encodeURIComponent(targetTask.nodeId)}/tasks/${encodeURIComponent(targetTask.taskId)}/chat`,
        {
          method: 'POST',
          body: JSON.stringify({ message: chatText.trim(), attachments: chatAttachments, seg }),
        },
      );
      setDraftTextByTask((prev) => prev[sendKey] === chatText ? { ...prev, [sendKey]: '' } : prev);
      setDraftAttsByTask((prev) => ({
        ...prev,
        [sendKey]: (prev[sendKey] || []).filter((file) => !chatAttachments.includes(file)),
      }));
      if (activeTaskRef.current === targetTask && (res?.mode === 'async' || !res?.reply)) {
        setChatRunning(true);
      }
      void loadHistory();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        activeTaskRef.current === targetTask &&
        /正在处理上一条|上一条.*未结束|already\s+running|chat.*running|\(409\)/i.test(msg)
      ) {
        setChatRunning(true);
      }
      notify('error', msg);
    } finally {
      setSendingTasks((prev) => ({ ...prev, [sendKey]: false }));
    }
  };

  const checkedList = Object.values(checkedTargets);

  const handleSendBroadcast = async () => {
    if (checkedList.length === 0 || broadcastSending || uploadingChat) return;
    if (!broadcastText.trim() && broadcastAttachments.length === 0) {
      notify('error', '请输入群发指令或添加附件');
      return;
    }
    setBroadcastSending(true);
    setBroadcastResults(null);
    try {
      const res = await apiFetch<{ results: BroadcastResultItem[] }>('/api/sessions/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          targets: checkedList.map((t) => ({ node_id: t.nodeId, task_id: t.taskId })),
          message: broadcastText.trim(),
          attachment_ids: broadcastAttachments.map((a) => a.id),
        }),
      });
      setBroadcastResults(res.results || []);
      const okCount = res.results.filter((r) => r.ok).length;
      const allSent = okCount === checkedList.length;
      const sentMsg = broadcastText.trim();
      const targetNodeIds = Array.from(new Set(checkedList.map((t) => t.nodeId)));
      const matchedTpl = broadcastTemplates.find((t) => t.id === selectedBroadcastTplId);
      const configuredDelay = Number(matchedTpl?.auto_collect_delay_sec || broadcastTplAutoDelay || 0);
      const autoDelaySec =
        configuredDelay > 0
          ? configuredDelay
          : /task_credentials|report_finding|凭据池|封版收口|强制入池/i.test(sentMsg)
            ? 25
            : 0;
      if (allSent) {
        setBroadcastText((prev) => prev === broadcastText ? '' : prev);
        setBroadcastAttachments((prev) => prev.filter((file) => !broadcastAttachments.includes(file)));
      }
      notify(
        allSent ? 'success' : 'error',
        `群发完成：${okCount}/${checkedList.length} 个主 Agent 已接收指令${okCount > 0 && autoDelaySec > 0 ? `（${autoDelaySec} 秒后自动刷新凭据池与战果）` : ''}`,
      );
      if (checkedTargets[activeTaskKey]) void loadHistory();
      void apiFetch('/api/sessions/collect', { method: 'POST', body: '{}' })
        .then(() => Promise.all([refreshIndex(), refreshHub.current()]))
        .catch(() => notify('error', '群发后的会话索引刷新失败'));
      if (okCount > 0 && autoDelaySec > 0) {
        if (delayedCollectTimerRef.current !== null) {
          window.clearTimeout(delayedCollectTimerRef.current);
        }
        delayedCollectTimerRef.current = window.setTimeout(() => {
          delayedCollectTimerRef.current = null;
          void apiFetch('/api/sessions/collect', {
            method: 'POST',
            body: JSON.stringify({
              node_ids: targetNodeIds,
              include_sessions: true,
              include_credentials: true,
            }),
          })
            .then(() => Promise.all([refreshIndex(), refreshHub.current()]))
            .catch(() => undefined);
        }, autoDelaySec * 1000);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBroadcastSending(false);
    }
  };

  const handleStopChat = async () => {
    if (!activeTask) return;
    try {
      await apiFetch(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat/stop`,
        { method: 'POST', body: '{}' },
      );
      if (activeTaskRef.current !== activeTask) return;
      setChatRunning(false);
      notify('success', '已发送停止主 Agent 指令');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewMainSegment = async () => {
    if (!activeTask) return;
    try {
      const out = await apiFetch<{ seq: number; current: number }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/sessions/new-main`,
        { method: 'POST', body: '{}' },
      );
      if (activeTaskRef.current !== activeTask) return;
      notify('success', `已新建主 Agent 会话段 #${out.seq}`);
      if (currentView.current === historyView) setActiveSession({ kind: 'main', seg: out.current ?? out.seq });
      await loadDirectory(activeTask.nodeId, activeTask.taskId);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveTargets = async (targets: Array<{ node_id: string; task_id: string }>) => {
    if (targets.length === 0) return;
    setArchiving(true);
    try {
      const res = await apiFetch<{
        results: Array<{ node_id: string; task_id: string; archived_new: number; error?: string }>;
      }>('/api/sessions/archive', {
        method: 'POST',
        body: JSON.stringify({
          targets: targets.map((t) => ({ ...t, include_workers: includeWorkersOnArchive })),
        }),
      });
      const totalNew = res.results.reduce((a, r) => a + r.archived_new, 0);
      await Promise.all([refreshIndex(), refreshHub.current()]);
      const failures = res.results.filter((r) => r.error);
      notify(failures.length ? 'error' : 'success',
        `归档新增 ${totalNew} 条记录${failures.length ? `，${failures.length} 个任务失败：${failures[0].error}` : ''}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setArchiving(false);
    }
  };

  const selectBroadcastPool = (mode: 'running' | 'active' | 'all') => {
    const pool =
      mode === 'running'
        ? filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running')
        : mode === 'active'
          ? filteredSessions.filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase()))
          : filteredSessions;
    const next: typeof checkedTargets = {};
    for (const s of pool) {
      next[`${s.node_id}:${s.task_id}`] = {
        nodeId: s.node_id,
        taskId: s.task_id,
        label: `${s.node_name} · ${s.task_name || `#${s.task_id}`}`,
      };
    }
    setCheckedTargets(next);
  };

  const openBroadcastModal = () => {
    if (sessionsIndex.length === 0) {
      notify('error', '请先点击「收集全集群会话」获取远端节点任务列表');
      return;
    }
    if (Object.keys(checkedTargets).length === 0) {
      const runningOnly = filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running');
      if (runningOnly.length > 0) {
        selectBroadcastPool('running');
      } else {
        selectBroadcastPool('active');
      }
    }
    const def =
      broadcastTemplates.find((t) => t.id === selectedBroadcastTplId) ||
      broadcastTemplates.find((t) => t.is_default) ||
      broadcastTemplates[0];
    if (def) {
      setSelectedBroadcastTplId(def.id);
      setBroadcastTplNameInput(def.name);
      setBroadcastTplCategory(def.category || 'custom');
      setBroadcastTplAutoDelay(Number(def.auto_collect_delay_sec || 0));
      setBroadcastTplIsDefault(def.is_default);
    }
    if (!broadcastText.trim()) {
      setBroadcastText(def?.content || DEFAULT_REPORT_PROMPT);
    }
    setBroadcastModalOpen(true);
  };

  const applyBroadcastTemplate = (tpl: BroadcastTemplateRecord) => {
    setSelectedBroadcastTplId(tpl.id);
    setBroadcastText(tpl.content);
    setBroadcastTplNameInput(tpl.name);
    setBroadcastTplCategory(tpl.category || 'custom');
    setBroadcastTplAutoDelay(Number(tpl.auto_collect_delay_sec || 0));
    setBroadcastTplIsDefault(tpl.is_default);
  };

  const handleSaveBroadcastTemplate = async (asNew: boolean) => {
    const name = broadcastTplNameInput.trim();
    const content = broadcastText.trim();
    if (!name || !content) {
      notify('error', '请填写模板名称并在下方输入群发信息内容');
      return;
    }
    setSavingBroadcastTpl(true);
    try {
      const res = await apiFetch<{ template: BroadcastTemplateRecord; templates: BroadcastTemplateRecord[] }>(
        '/api/sessions/broadcast-templates',
        {
          method: 'POST',
          body: JSON.stringify({
            id: asNew ? undefined : selectedBroadcastTplId || undefined,
            name,
            content,
            category: broadcastTplCategory,
            auto_collect_delay_sec: broadcastTplAutoDelay,
            is_default: broadcastTplIsDefault,
          }),
        },
      );
      setBroadcastTemplates(res.templates || []);
      setSelectedBroadcastTplId(res.template.id);
      setBroadcastTplCategory(res.template.category || 'custom');
      setBroadcastTplAutoDelay(Number(res.template.auto_collect_delay_sec || 0));
      setEditingBroadcastTpl(false);
      notify('success', `${asNew ? '已另存为新模板' : '已覆盖更新模板'}「${res.template.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingBroadcastTpl(false);
    }
  };

  const handleLoadBroadcastPresets = async (mode: 'merge' | 'reset' = 'merge') => {
    setLoadingBroadcastPresets(true);
    try {
      const res = await apiFetch<{ templates: BroadcastTemplateRecord[] }>(
        '/api/sessions/broadcast-templates/load-presets',
        {
          method: 'POST',
          body: JSON.stringify({ mode }),
        },
      );
      const list = res.templates || [];
      setBroadcastTemplates(list);
      const next = list.find((t) => t.id === selectedBroadcastTplId) || list.find((t) => t.is_default) || list[0];
      if (next) applyBroadcastTemplate(next);
      setBroadcastCategoryFilter('all');
      notify('success', mode === 'reset' ? '已重置为 6 套推荐战术模板' : '已载入 6 套推荐战术模板（自定义模板已保留）');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingBroadcastPresets(false);
    }
  };

  const handleDeleteBroadcastTemplate = async (id: string) => {
    try {
      const res = await apiFetch<{ templates: BroadcastTemplateRecord[] }>(
        `/api/sessions/broadcast-templates/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      const list = res.templates || [];
      setBroadcastTemplates(list);
      const nextDef = list.find((t) => t.is_default) || list[0];
      setSelectedBroadcastTplId(nextDef?.id || '');
      notify('success', '已删除群发模板');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  useLayoutEffect(() => {
    archiveReqRef.current++;
    setArchiveResults([]);
    setSearchingArchive(false);
  }, [activeTaskKey, nodeFilter]);

  const handleArchiveSearch = async (overrideOnlyActive?: boolean) => {
    const scopeOnlyActive = overrideOnlyActive !== undefined ? overrideOnlyActive : onlyActiveTaskArchive;
    const request = ++archiveReqRef.current;
    setArchiveResults([]);
    if (scopeOnlyActive && !activeTask) {
      setSearchingArchive(false);
      notify('error', '请先选择任务');
      return;
    }
    setSearchingArchive(true);
    try {
      const qs = new URLSearchParams();
      if (archiveQuery.trim()) qs.set('q', archiveQuery.trim());
      if (scopeOnlyActive && activeTask) {
        qs.set('node_id', activeTask.nodeId);
        qs.set('task_id', activeTask.taskId);
      } else if (nodeFilter) {
        qs.set('node_id', nodeFilter);
      }
      const res = await apiFetch<{ items: ArchivedSearchItem[] }>(`/api/sessions/archive/search?${qs.toString()}`);
      if (archiveReqRef.current === request) setArchiveResults(res.items || []);
    } catch (err) {
      if (archiveReqRef.current === request) notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (archiveReqRef.current === request) setSearchingArchive(false);
    }
  };

  const jumpNativeTaskPanel = (nodeId: string, taskId: string) => {
    const node = nodeMap.get(nodeId);
    if (!node) {
      notify('error', '找不到该节点配置');
      return;
    }
    onEnterNodePanel(node, `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions`);
  };

  const inferProviderKey = useCallback(
    (c: NonNullable<ClusterHighlightsResponse['credentials']>[number]): SupplyProviderKey => inferSupplyProviderKey(c),
    [],
  );

  const PROVIDER_ORDER = SUPPLY_PROVIDER_ORDER;

  const updateCredCopyMode = (next: 'supply' | 'audit') => {
    setCredCopyMode(next);
    try {
      window.localStorage.setItem('artex_cred_copy_mode_v3', next);
    } catch {
      // ignore storage access issues
    }
  };

  const updateOnlySupplyProviders = (next: boolean) => {
    setOnlySupplyProviders(next);
    if (next && credProviderFilter !== 'all' && !CORE_SUPPLY_GROUP_SET.has(credProviderFilter as SupplyProviderKey)) {
      setCredProviderFilter('all');
    }
    try {
      window.localStorage.setItem('artex_cred_only_core_v3', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateHideNonAiMisc = (next: boolean) => {
    setHideNonAiMisc(next);
    if (!next) setNonAiMiscDrawerOpen(false);
    try {
      window.localStorage.setItem('artex_cred_hide_non_ai_misc_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateCredReadFilter = (next: 'all' | 'unread' | 'read') => {
    setCredReadFilter(next);
    try {
      window.localStorage.setItem('artex_cred_read_filter', next);
    } catch {
      // ignore storage access issues
    }
  };

  const updateAutoMarkReadOnCopy = (next: boolean) => {
    setAutoMarkReadOnCopy(next);
    try {
      window.localStorage.setItem('artex_cred_auto_mark_read_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateHideMockCredentials = (next: boolean) => {
    setHideMockCredentials(next);
    try {
      window.localStorage.setItem('artex_cred_hide_mock_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const isLikelyMockCredential = useCallback((rawSecret: string): boolean => {
    const s = (rawSecret || '').trim();
    if (!s) return true;
    if (/^https?:\/\/[^|]+\|[^|]+/.test(s)) {
      const [resPart = '', keyPart = ''] = s.split('|');
      if (/(?:example|your-resource|placeholder|dummy|mock)\.(?:openai|services\.ai|cognitiveservices)\.azure\.com/i.test(resPart)) {
        return true;
      }
      if (/(.)\1{7,}/.test(keyPart)) return true;
      const stripped = keyPart.toLowerCase().replace(/[-_]/g, '');
      if (stripped.length >= 16 && new Set(stripped).size <= 4) return true;
      return /(?:fake|mock|dummy|placeholder|example|sample[_-]?key|test[_-]?key)/i.test(keyPart);
    }
    if (/^(?:AKIA|ASIA|ABSK)[A-Za-z0-9+/=_-]+\|/.test(s)) {
      const [p1 = '', p2 = ''] = s.split('|');
      return isLikelyMockCredential(p1) || Boolean(p2 && /(.)\1{7,}/.test(p2));
    }
    if (s.startsWith('{') && s.includes('"service_account"')) {
      return /example|placeholder|dummy|your-project/i.test(s);
    }
    const lower = s.toLowerCase();
    if (
      lower.includes('notarealkey') ||
      lower.includes('mocktest') ||
      lower.includes('justformock') ||
      lower.includes('your-api-key') ||
      lower.includes('your_api_key') ||
      lower.includes('1234567890abcdef') ||
      lower.includes('verysecretlongkey') ||
      lower.includes('setup-token-value') ||
      lower.includes('placeholder') ||
      lower.includes('example') ||
      lower.includes('dummy') ||
      lower.includes('fake-key') ||
      lower.includes('fake_key') ||
      lower.includes('sample-key') ||
      lower.includes('sample_key') ||
      lower.endsWith('-test') ||
      lower.endsWith('_test') ||
      lower.endsWith('-mock') ||
      lower.endsWith('_mock')
    ) {
      return true;
    }
    if (/^(?:sk|gsk_|AIza)[xX*01_-]{12,}$/.test(s)) {
      return true;
    }
    const body = s.replace(
      /^(?:sk-ant-(?:api\d+|oat\d+|usr|sid\d+)-|sk-proj-|sk-svcacct-|sk-or-v1-|sk-admin-|sk-|gsk_|AIza|gh[pousr]_|AKIA|ASIA|xox[baprs]-)/i,
      '',
    );
    if (body !== s && body.length > 0) {
      if (
        /^(?:fake|mock|dummy|sample|revok(?:e|ed)|invalid|test(?:ing)?(?:[-_0-9]|$)|xxxx|000000|111111|aaaaaa)/i.test(
          body,
        )
      ) {
        return true;
      }
      if (/(.)\1{7,}/.test(body)) {
        return true;
      }
      const stripped = body.toLowerCase().replace(/[-_]/g, '');
      if (stripped.length >= 16 && new Set(stripped).size <= 4) {
        return true;
      }
    }
    const antMatch = /^sk-ant-(?:api\d+|oat\d+|usr|sid\d+)-(.+)$/.exec(s);
    if (antMatch) {
      const antBody = antMatch[1];
      if (!/[A-Z]/.test(antBody) && /^[a-z0-9]+(?:-[a-z0-9]+){1,8}$/.test(antBody)) {
        return true;
      }
    }
    return false;
  }, []);

  const updateHideInvalidCredentials = (next: boolean) => {
    setHideInvalidCredentials(next);
    try {
      window.localStorage.setItem('artex_cred_hide_invalid_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateHideOpenAiBonusRisk = (next: boolean) => {
    setHideOpenAiBonusRisk(next);
    try {
      window.localStorage.setItem('artex_cred_hide_oai_bonus_risk_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateAzureDomainFilter = (next: 'all' | 'compliant' | 'legacy') => {
    setAzureDomainFilter(next);
    try {
      window.localStorage.setItem('artexfleet_azure_domain_filter', next);
    } catch {
      // ignore storage access issues
    }
  };

  const loadArchivedCredentialsRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!isActive || !aiClassifyStatus?.running) return;
    const t = window.setInterval(async () => {
      try {
        const qs = nodeFilter ? `?node_id=${encodeURIComponent(nodeFilter)}` : '';
        const res = await apiFetch<{ status: NonNullable<ClusterHighlightsResponse['credential_ai_status']> }>(
          `/api/sessions/credentials/ai-status${qs}`,
        );
        setAiClassifyStatus(res.status);
        if (!res.status.running) {
          void Promise.all([loadHubData(), loadArchivedCredentialsRef.current()]);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2200);
    return () => window.clearInterval(t);
  }, [isActive, aiClassifyStatus?.running, loadHubData, nodeFilter]);

  const handleRunAiClassify = async (opts?: {
    force?: boolean;
    autoEnabled?: boolean;
    autoArchiveInvalid?: boolean;
    autoProbeTiming?: 'after_task_done' | 'realtime';
    zeroCostOnly?: boolean;
    distributedEgress?: boolean;
    skipPaidOnBulk?: boolean;
    skipProbeProviders?: string[];
    targetProbeModels?: Record<string, string[] | string>;
    resetTargetProbeModels?: boolean;
    mode?: 'all' | 'probe_only' | 'ai_only';
    scope?: 'active' | 'archived';
    archivedFilter?: 'all' | 'recoverable';
  }) => {
    setTriggeringAiClassify(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        started?: boolean;
        completed?: boolean;
        scope?: string;
        revived_paid_count?: number;
        status: NonNullable<ClusterHighlightsResponse['credential_ai_status']>;
      }>('/api/sessions/credentials/ai-classify', {
        method: 'POST',
        body: JSON.stringify({
          force: opts?.force,
          auto_enabled: opts?.autoEnabled,
          auto_archive_invalid: opts?.autoArchiveInvalid,
          auto_probe_timing: opts?.autoProbeTiming,
          zero_cost_only: opts?.zeroCostOnly,
          distributed_egress: opts?.distributedEgress,
          skip_paid_on_bulk: opts?.skipPaidOnBulk,
          skip_probe_providers: opts?.skipProbeProviders,
          target_probe_models: opts?.targetProbeModels,
          reset_target_probe_models: opts?.resetTargetProbeModels,
          mode: opts?.mode,
          scope: opts?.scope,
          archived_filter: opts?.archivedFilter,
          node_id: nodeFilter || undefined,
        }),
      });
      setAiClassifyStatus(res.status);
      const isArchivedScope = opts?.scope === 'archived';
      if (opts?.resetTargetProbeModels) {
        notify('success', '已恢复默认优先验活模型');
      } else if (opts?.targetProbeModels !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        notify('success', '已保存优先验活模型');
      } else if (opts?.autoProbeTiming !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        notify(
          'success',
          opts.autoProbeTiming === 'after_task_done'
            ? '已切换为「结单后验活」'
            : '已切换为「实时验活」',
        );
      } else if (opts?.skipProbeProviders !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        const providerNameMap: Record<string, string> = {
          vertex: 'Vertex',
          aws: 'AWS',
          ant: 'Anthropic',
          gemini: 'Gemini',
          oai: 'OpenAI',
          azure: 'Azure',
          or: 'OpenRouter',
        };
        const updatedList = res.status.skip_probe_providers ?? opts.skipProbeProviders;
        const labels = updatedList.map((k) => providerNameMap[k] || k);
        notify(
          'success',
          labels.length > 0
            ? `已更新跳过自动验活：${labels.join('、')}`
            : '已关闭跳过自动验活',
        );
      } else if (opts?.distributedEgress !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        notify(
          'success',
          opts.distributedEgress
            ? `已开启节点分散出口（${res.status.egress_nodes_available ?? 0} 台在线）`
            : '已切换为主控直连出口',
        );
      } else if (opts?.skipPaidOnBulk !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        notify(
          'success',
          opts.skipPaidOnBulk
            ? '已开启全量重测跳过已付费'
            : '已关闭全量跳过已付费',
        );
      } else if (opts?.zeroCostOnly !== undefined && opts.force === undefined && opts.mode === undefined && !isArchivedScope) {
        notify(
          'success',
          opts.zeroCostOnly
            ? '已切换为零消费验活'
            : '已切换为深度验余额',
        );
      } else if (
        opts?.autoArchiveInvalid !== undefined &&
        opts.force === undefined &&
        opts.mode === undefined &&
        !isArchivedScope
      ) {
        notify('success', opts.autoArchiveInvalid ? '已开启无效凭据与账号自动归档' : '已关闭无效自动归档');
      } else if (
        opts?.autoEnabled !== undefined &&
        opts.force === undefined &&
        opts.mode === undefined &&
        !isArchivedScope
      ) {
        notify('success', opts.autoEnabled ? '已开启新凭据自动验活' : '已关闭新凭据自动验活');
      } else if (res.completed && res.started) {
        const probedCount = res.status.probed || 0;
        if (isArchivedScope) {
          const revivedNote =
            (res.revived_paid_count ?? 0) > 0 ? `，发现 ${res.revived_paid_count} 条付费可用 Key 可复活` : '';
          notify(
            'success',
            `归档库复测验活已完成（实测 ${probedCount} 条，更新 ${res.status.classified} 条${revivedNote}）`,
          );
          await Promise.all([loadHubData(), loadArchivedCredentialsRef.current()]);
        } else {
          notify(
            'success',
            probedCount > 0
              ? `实测探活与归类已完成（实测 ${probedCount} 条，共更新 ${res.status.classified} 条）`
              : `凭据识别归类已完成（共更新 ${res.status.classified} 条）`,
          );
          await Promise.all([loadHubData(), loadArchivedCredentialsRef.current()]);
        }
      } else if (res.started) {
        notify(
          'success',
          isArchivedScope
            ? `已启动后台归档库复测验活（共 ${res.status.total} 条），完成后将自动刷新并标出可复活付费 Key`
            : `已启动后台批量实测探活与归类（共 ${res.status.total} 条），完成后将自动刷新`,
        );
      } else {
        notify('success', isArchivedScope ? '当前归档库筛选范围内没有可复测的凭据' : '当前所有凭据均已完成实测与归类');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTriggeringAiClassify(false);
    }
  };

  const isGoogleLowTierCandidate = (
    c: NonNullable<ClusterHighlightsResponse['credentials']>[number],
  ): boolean => {
    const sec = c.secret || '';
    return (
      c.kind === 'gemini_key' ||
      c.kind === 'vertex_api_key' ||
      sec.startsWith('AIza') ||
      sec.startsWith('AQ.Ab8')
    );
  };

  const handleProbeCredentialsSubset = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>[number][],
    label: string,
    opts?: { rowId?: string; groupKey?: string; isSelectedBatch?: boolean; deepAudit?: boolean },
  ) => {
    if (items.length === 0) return;
    if (opts?.rowId) {
      setProbingCredIds((prev) => ({ ...prev, [opts.rowId!]: true }));
    }
    if (opts?.groupKey) {
      setProbingGroupKey(opts.groupKey);
    }
    if (opts?.isSelectedBatch) {
      setProbingSelected(true);
    }
    try {
      const res = await apiFetch<{
        ok: boolean;
        started?: boolean;
        completed?: boolean;
        targeted?: boolean;
        scope?: string;
        probed?: number;
        classified?: number;
        processed?: number;
        archived?: number;
        revived_paid_count?: number;
        tier_counts?: Record<string, number>;
        results?: Array<{
          cred_key_hash: string;
          tier: string;
          summary: string;
          sub_provider: string;
          model_used: string;
        }>;
        status?: NonNullable<ClusterHighlightsResponse['credential_ai_status']>;
      }>('/api/sessions/credentials/ai-classify', {
        method: 'POST',
        body: JSON.stringify({
          force: true,
          mode: 'all',
          scope: credVaultMode === 'archived' ? 'archived' : 'active',
          ...(opts?.deepAudit ? { deep_audit: true } : {}),
          items: items.map((c) => ({
            secret: c.secret,
            domain: c.domain,
            username: c.username,
          })),
        }),
      });
      if (res.status) {
        setAiClassifyStatus(res.status);
      }
      const tierLabels: Record<string, string> = {
        paid: '付费可用',
        low_tier: '仅低阶可用',
        free: '免费/受限',
        invalid: '已失效',
        mock: '测试桩假Key',
        unverified: '待核验',
      };
      if (res.completed && res.started) {
        const autoArchivedNote =
          credVaultMode !== 'archived' && (res.archived ?? 0) > 0
            ? `，已自动归档 ${res.archived} 条无效项`
            : '';
        if (items.length === 1 && res.results?.[0]) {
          const r = res.results[0];
          const tierLabel = tierLabels[r.tier] || r.tier;
          const archivedReviveNote =
            credVaultMode === 'archived' && r.tier === 'paid'
              ? '，可移回活跃池使用'
              : opts?.deepAudit && credVaultMode !== 'archived' && credTierFilter === 'low_tier' && r.tier === 'paid'
                ? '，已复活回付费可用'
                : '';
          notify(
            'success',
            `${opts?.deepAudit ? '深度体检完成' : '单条验活完成'}：${tierLabel}${r.summary ? `（${r.summary}）` : ''}${archivedReviveNote}${autoArchivedNote}`,
          );
        } else {
          const counts = res.tier_counts || {};
          const parts = (['paid', 'low_tier', 'free', 'invalid', 'unverified', 'mock'] as const)
            .filter((k) => Number(counts[k] || 0) > 0)
            .map((k) => `${counts[k]} ${tierLabels[k]}`);
          const revivedFromLow =
            opts?.deepAudit && credVaultMode !== 'archived' && credTierFilter === 'low_tier'
              ? Number(counts.paid || 0)
              : 0;
          const verified38Or4h =
            opts?.deepAudit && credVaultMode !== 'archived'
              ? (res.results || []).filter(
                  (r) => r.tier === 'low_tier' && /可跑(?:3\.8-flash|4H)/.test(r.summary || ''),
                ).length
              : 0;
          const revivedNote =
            credVaultMode === 'archived' && (res.revived_paid_count ?? 0) > 0
              ? `，发现 ${res.revived_paid_count} 条付费可用可复活`
              : revivedFromLow > 0
                ? `，已复活 ${revivedFromLow} 条回付费可用`
                : '';
          const verified38Note =
            verified38Or4h > 0 ? `（其中 ${verified38Or4h} 条实测可跑 3.8-flash/4H）` : '';
          notify(
            'success',
            `${label}验活完成（${res.processed ?? items.length} 条）：${parts.join(' · ') || '已完成'}${verified38Note}${revivedNote}${autoArchivedNote}`,
          );
        }
        await Promise.all([loadHubData(), loadArchivedCredentialsRef.current()]);
      } else if (res.started) {
        notify(
          'success',
          `已启动后台「${label}」验活（共 ${res.status?.total || items.length} 条），完成后将自动刷新`,
        );
      } else {
        notify('success', `「${label}」没有可验活的凭据`);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (opts?.rowId) {
        setProbingCredIds((prev) => {
          const next = { ...prev };
          delete next[opts.rowId!];
          return next;
        });
      }
      if (opts?.groupKey) {
        setProbingGroupKey((prev) => (prev === opts.groupKey ? null : prev));
      }
      if (opts?.isSelectedBatch) {
        setProbingSelected(false);
      }
    }
  };

  const vaultAllNodesSearchMatched = useMemo(() => {
    const q = search.trim().toLowerCase();
    const sourcePool = credVaultMode === 'archived' ? archivedCredentials : intel?.credentials || [];
    return sourcePool.filter((c) => {
      if (isAccountPoolCredential(c) || isSlackTokenCredential(c)) return false;
      if (!q) return true;
      return (
        c.secret.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q) ||
        (c.ai_tag?.sub_provider || '').toLowerCase().includes(q) ||
        (c.ai_tag?.summary || '').toLowerCase().includes(q) ||
        (c.ai_tag?.base_url || '').toLowerCase().includes(q) ||
        c.domain.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        c.sources.some((s) => s.node_name.toLowerCase().includes(q) || (s.task_name || '').toLowerCase().includes(q))
      );
    });
  }, [credVaultMode, archivedCredentials, intel?.credentials, search]);

  const rawSearchMatchedCredentials = useMemo(() => {
    if (!nodeFilter) return vaultAllNodesSearchMatched;
    return vaultAllNodesSearchMatched.filter((c) =>
      c.sources.some((s) => s.node_id === nodeFilter || s.node_name === nodeFilter),
    );
  }, [vaultAllNodesSearchMatched, nodeFilter]);

  const isMockCredItem = useCallback(
    (c: NonNullable<ClusterHighlightsResponse['credentials']>[number]) =>
      isLikelyMockCredential(c.secret) || c.ai_tag?.tier === 'mock',
    [isLikelyMockCredential],
  );

  const getEffectiveCredTier = useCallback(
    (c: NonNullable<ClusterHighlightsResponse['credentials']>[number]): 'paid' | 'low_tier' | 'free' | 'invalid' | 'unverified' => {
      const t = c.ai_tag?.tier;
      if (t === 'paid' || t === 'low_tier' || t === 'free' || t === 'invalid') return t;
      return 'unverified';
    },
    [],
  );

  const hiddenMockCredCount = useMemo(
    () => rawSearchMatchedCredentials.filter((c) => isMockCredItem(c)).length,
    [rawSearchMatchedCredentials, isMockCredItem],
  );

  const activeAccountItems = useMemo(
    () => (intel?.credentials || []).filter((c) => isAccountPoolCredential(c)),
    [intel?.credentials],
  );
  const archivedAccountItems = useMemo(
    () => archivedCredentials.filter((c) => isAccountPoolCredential(c)),
    [archivedCredentials],
  );
  const activeSlackItems = useMemo(
    () => (intel?.credentials || []).filter((c) => !isAccountPoolCredential(c) && isSlackTokenCredential(c)),
    [intel?.credentials],
  );
  const archivedSlackItems = useMemo(
    () => archivedCredentials.filter((c) => !isAccountPoolCredential(c) && isSlackTokenCredential(c)),
    [archivedCredentials],
  );

  // Never silently hide invalid items inside 已归档 (auto-archived invalid keys live there!)
  const effectiveHideInvalid = credVaultMode === 'active' && hideInvalidCredentials;
  const effectiveCredReadFilter = credVaultMode === 'archived' ? 'all' : credReadFilter;

  const applyVaultHygiene = useCallback(
    (list: NonNullable<ClusterHighlightsResponse['credentials']>, excludeInvalid: boolean) =>
      list.filter((c) => {
        if (isAccountPoolCredential(c) || isSlackTokenCredential(c)) return false;
        if (hideMockCredentials && isMockCredItem(c)) return false;
        if (hideNonAiMisc && isNonAiMiscCredential(c)) return false;
        if (onlySupplyProviders && !CORE_SUPPLY_GROUP_SET.has(inferProviderKey(c))) return false;
        if (hideOpenAiBonusRisk && isOpenAiCreditsBonusHighRisk(c)) return false;
        if (excludeInvalid && getEffectiveCredTier(c) === 'invalid') return false;
        return true;
      }),
    [hideMockCredentials, isMockCredItem, hideNonAiMisc, onlySupplyProviders, inferProviderKey, hideOpenAiBonusRisk, getEffectiveCredTier],
  );

  const apiActiveCredsCount = useMemo(
    () => applyVaultHygiene(intel?.credentials || [], hideInvalidCredentials).length,
    [intel?.credentials, applyVaultHygiene, hideInvalidCredentials],
  );
  const apiArchivedCreds = useMemo(
    () => archivedCredentials.filter((c) => !isAccountPoolCredential(c) && !isSlackTokenCredential(c)),
    [archivedCredentials],
  );
  const apiArchivedVisibleCount = useMemo(
    () => applyVaultHygiene(archivedCredentials, false).length,
    [archivedCredentials, applyVaultHygiene],
  );

  const archivedNodeScoped = useMemo(() => {
    const base = applyVaultHygiene(archivedCredentials, false);
    if (!nodeFilter) return base;
    return base.filter((c) => c.sources.some((s) => s.node_id === nodeFilter || s.node_name === nodeFilter));
  }, [archivedCredentials, applyVaultHygiene, nodeFilter]);

  const archivedRevivablePaid = useMemo(
    () => archivedNodeScoped.filter((c) => c.ai_tag?.tier === 'paid'),
    [archivedNodeScoped],
  );

  const archivedRecoverableCount = useMemo(
    () => archivedNodeScoped.filter((c) => getEffectiveCredTier(c) !== 'invalid').length,
    [archivedNodeScoped, getEffectiveCredTier],
  );

  // Strict top-down filter pipeline so EVERY count matches mathematically:
  // 1) Vault + Search + Hygiene (mock / core providers / bonusRisk / readStatus)
  // 2) Node filter -> drives Row 2 (Tier counts: all = paid + free + unverified [+ invalid])
  // 3) Tier filter -> drives Row 3 (Provider counts: sum of providers === selected Tier count)
  // 4) Provider filter -> drives visible list (共 X 条凭据 === selected Provider count)
  const credMachinePills = useMemo(() => {
    const cleanPool = vaultAllNodesSearchMatched.filter((c) => {
      if (hideMockCredentials && isMockCredItem(c)) return false;
      if (hideNonAiMisc && isNonAiMiscCredential(c)) return false;
      if (onlySupplyProviders && !CORE_SUPPLY_GROUP_SET.has(inferProviderKey(c))) return false;
      if (hideOpenAiBonusRisk && isOpenAiCreditsBonusHighRisk(c)) return false;
      if (effectiveHideInvalid && getEffectiveCredTier(c) === 'invalid') return false;
      if (effectiveCredReadFilter === 'unread' && c.is_harvested) return false;
      if (effectiveCredReadFilter === 'read' && !c.is_harvested) return false;
      return true;
    });
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const n of nodes) {
      map.set(n.id, { id: n.id, name: n.name, count: 0 });
    }
    for (const c of cleanPool) {
      const seenNodeKeys = new Set<string>();
      for (const s of c.sources || []) {
        const key = s.node_id && map.has(s.node_id) ? s.node_id : s.node_id || s.node_name;
        if (!key || seenNodeKeys.has(key)) continue;
        seenNodeKeys.add(key);
        const existing = map.get(key);
        if (existing) {
          existing.count++;
        } else {
          map.set(key, { id: key, name: s.node_name || key, count: 1 });
        }
      }
    }
    const items = Array.from(map.values()).sort((a, b) => {
      if ((b.count > 0 ? 1 : 0) !== (a.count > 0 ? 1 : 0)) return b.count - a.count;
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
    return { totalCount: cleanPool.length, items };
  }, [
    vaultAllNodesSearchMatched,
    hideMockCredentials,
    isMockCredItem,
    hideNonAiMisc,
    onlySupplyProviders,
    inferProviderKey,
    hideOpenAiBonusRisk,
    effectiveHideInvalid,
    credTierFilter,
    getEffectiveCredTier,
    effectiveCredReadFilter,
    nodes,
  ]);

  const mockFilteredCredentials = useMemo(
    () =>
      hideMockCredentials
        ? rawSearchMatchedCredentials.filter((c) => !isMockCredItem(c))
        : rawSearchMatchedCredentials,
    [rawSearchMatchedCredentials, hideMockCredentials, isMockCredItem],
  );

  const hiddenInvalidCredCount = useMemo(
    () =>
      mockFilteredCredentials.filter((c) => {
        if (hideNonAiMisc && isNonAiMiscCredential(c)) return false;
        return getEffectiveCredTier(c) === 'invalid';
      }).length,
    [mockFilteredCredentials, hideNonAiMisc, getEffectiveCredTier],
  );

  const nonAiMiscItems = useMemo(
    () =>
      mockFilteredCredentials.filter((c) => {
        if (!isNonAiMiscCredential(c)) return false;
        if (effectiveHideInvalid && getEffectiveCredTier(c) === 'invalid') return false;
        return true;
      }),
    [mockFilteredCredentials, effectiveHideInvalid, getEffectiveCredTier],
  );

  const nonAiMiscGroups = useMemo(() => {
    const map = new Map<string, NonNullable<ClusterHighlightsResponse['credentials']>>();
    for (const c of nonAiMiscItems) {
      const key = (c.ai_tag?.sub_provider || '').trim() || c.label || c.kind || 'misc';
      const arr = map.get(key) || [];
      arr.push(c);
      map.set(key, arr);
    }
    return Array.from(map.entries())
      .map(([label, items]) => ({ key: label, label, items }))
      .sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
  }, [nonAiMiscItems]);

  const hiddenNonAiMiscCount = nonAiMiscItems.length;

  const hiddenNonSupplyCount = useMemo(
    () =>
      mockFilteredCredentials.filter((c) => {
        if (hideNonAiMisc && isNonAiMiscCredential(c)) return false;
        if (effectiveHideInvalid && getEffectiveCredTier(c) === 'invalid') return false;
        return !CORE_SUPPLY_GROUP_SET.has(inferProviderKey(c));
      }).length,
    [mockFilteredCredentials, hideNonAiMisc, effectiveHideInvalid, getEffectiveCredTier, inferProviderKey],
  );

  const hygieneScopedBeforeTier = useMemo(() => {
    return mockFilteredCredentials.filter((c) => {
      if (hideNonAiMisc && isNonAiMiscCredential(c)) return false;
      if (onlySupplyProviders && !CORE_SUPPLY_GROUP_SET.has(inferProviderKey(c))) return false;
      if (hideOpenAiBonusRisk && isOpenAiCreditsBonusHighRisk(c)) return false;
      return true;
    });
  }, [mockFilteredCredentials, hideNonAiMisc, onlySupplyProviders, inferProviderKey, hideOpenAiBonusRisk]);

  const hiddenOpenAiBonusRiskCount = useMemo(
    () =>
      mockFilteredCredentials.filter((c) => {
        if (onlySupplyProviders && !CORE_SUPPLY_GROUP_SET.has(inferProviderKey(c))) return false;
        if (effectiveHideInvalid && getEffectiveCredTier(c) === 'invalid') return false;
        return isOpenAiCreditsBonusHighRisk(c);
      }).length,
    [mockFilteredCredentials, onlySupplyProviders, inferProviderKey, effectiveHideInvalid, getEffectiveCredTier],
  );

  // Tier counts are ALWAYS scoped to the full current vault + node + search + read filter (NEVER narrowed by provider)
  // so Row 2 totals are rock-solid and Row 3 (Providers) sums up cleanly to the selected Row 2 pill.
  const credTierCounts = useMemo(() => {
    const counts = { all: 0, paid: 0, low_tier: 0, free: 0, unverified: 0, invalid: 0 };
    for (const c of hygieneScopedBeforeTier) {
      if (effectiveCredReadFilter === 'unread' && c.is_harvested) continue;
      if (effectiveCredReadFilter === 'read' && !c.is_harvested) continue;
      const tier = getEffectiveCredTier(c);
      counts[tier]++;
      if (!effectiveHideInvalid || tier !== 'invalid') {
        counts.all++;
      }
    }
    return counts;
  }, [hygieneScopedBeforeTier, effectiveCredReadFilter, getEffectiveCredTier, effectiveHideInvalid]);

  const queryFilteredCredentials = useMemo(() => {
    if (credTierFilter === 'invalid') {
      return hygieneScopedBeforeTier.filter((c) => getEffectiveCredTier(c) === 'invalid');
    }
    let list = effectiveHideInvalid
      ? hygieneScopedBeforeTier.filter((c) => getEffectiveCredTier(c) !== 'invalid')
      : hygieneScopedBeforeTier;
    if (credTierFilter !== 'all') {
      list = list.filter((c) => getEffectiveCredTier(c) === credTierFilter);
    }
    return list;
  }, [hygieneScopedBeforeTier, credTierFilter, effectiveHideInvalid, getEffectiveCredTier]);

  const readStatusCounts = useMemo(() => {
    let unread = 0;
    let read = 0;
    for (const c of queryFilteredCredentials) {
      if (c.is_harvested) read++;
      else unread++;
    }
    return { all: queryFilteredCredentials.length, unread, read };
  }, [queryFilteredCredentials]);

  const baseCredentials = useMemo(() => {
    if (effectiveCredReadFilter === 'unread') return queryFilteredCredentials.filter((c) => !c.is_harvested);
    if (effectiveCredReadFilter === 'read') return queryFilteredCredentials.filter((c) => Boolean(c.is_harvested));
    return queryFilteredCredentials;
  }, [queryFilteredCredentials, effectiveCredReadFilter]);

  const providerCounts = useMemo(() => {
    const counts: Record<string, number> = { all: baseCredentials.length };
    for (const p of PROVIDER_ORDER) counts[p] = 0;
    for (const c of baseCredentials) {
      const k = inferProviderKey(c);
      counts[k] = (counts[k] || 0) + 1;
    }
    return counts;
  }, [baseCredentials]);

  const providerScopedCredentials = useMemo(() => {
    if (credProviderFilter === 'all') return baseCredentials;
    return baseCredentials.filter((c) => inferProviderKey(c) === credProviderFilter);
  }, [baseCredentials, credProviderFilter]);

  const visibleCredentials = useMemo(() => {
    if (azureDomainFilter === 'all') return providerScopedCredentials;
    return providerScopedCredentials.filter((c) => {
      const g = inferProviderKey(c);
      if (g !== 'azure_oai' && g !== 'azure_claude') return true;
      const status = parseAzureCredential(c).urlStatus;
      return azureDomainFilter === 'compliant' ? status === 'ok' : status === 'legacy_openai_only';
    });
  }, [providerScopedCredentials, azureDomainFilter]);

  const visibleCredById = useMemo(
    () => new Map(visibleCredentials.map((c) => [c.id, c])),
    [visibleCredentials],
  );

  const groupedCredentials = useMemo(() => {
    const map = new Map<string, typeof providerScopedCredentials>();
    for (const p of PROVIDER_ORDER) map.set(p, []);
    for (const c of providerScopedCredentials) {
      const g = inferProviderKey(c);
      const list = map.get(g) || [];
      list.push(c);
      map.set(g, list);
    }
    return PROVIDER_ORDER.map((group) => ({
      group,
      items: map.get(group) || [],
    })).filter((g) => g.items.length > 0);
  }, [providerScopedCredentials]);

  const updateCredCopyWithHeaders = (next: boolean) => {
    setCredCopyWithHeaders(next);
    try {
      window.localStorage.setItem('artex_cred_copy_with_headers_v2', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateCredCopyWithMeta = (next: boolean) => {
    setCredCopyWithMeta(next);
    try {
      window.localStorage.setItem('artex_cred_copy_with_meta_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const formatCredentialLine = (
    c: NonNullable<ClusterHighlightsResponse['credentials']>[number],
    forcePlain = false,
  ) => {
    if (!forcePlain && isAccountPoolCredential(c)) {
      const acct = parseAccountCredential(c);
      return acct.displayTitle;
    }
    if (!forcePlain && (c.kind === 'vertex_sa_json' || (c.secret.trim().startsWith('{') && c.secret.includes('"service_account"')))) {
      const vx = parseVertexCredential(c);
      if (vx.subtype === 'adc_json') {
        return vx.projectId
          ? `vertex-sa:${vx.projectId} (${vx.clientEmail || 'service_account'})`
          : maskSecretValue(c.secret);
      }
    }
    const prefixed = extractPrefixedCredentialParts(c.secret);
    const providerKey = inferProviderKey(c);
    const isPureOfficialKeyGroup = PURE_SINGLE_KEY_GROUPS.has(providerKey);
    const displaySecret =
      (prefixed.prefix === 'token' || prefixed.prefix === 'relay') && isPureOfficialKeyGroup
        ? prefixed.rawKey
        : c.secret;
    const val = forcePlain || revealSecrets ? displaySecret : maskSecretValue(displaySecret);
    if (isPureOfficialKeyGroup) {
      return val;
    }
    if (c.domain || c.username) {
      return `${c.domain ? `${c.domain} ` : ''}${c.username ? `${c.username}:` : ''}${val}`.trim();
    }
    return val;
  };

  const writeTextToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below for plain HTTP origins (e.g. http://203.0.113.47:9090)
    }
    const sel = window.getSelection();
    const savedRanges: Range[] = [];
    if (sel && sel.rangeCount > 0) {
      for (let i = 0; i < sel.rangeCount; i++) {
        savedRanges.push(sel.getRangeAt(i).cloneRange());
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    } finally {
      if (sel && savedRanges.length > 0) {
        try {
          sel.removeAllRanges();
          for (const r of savedRanges) sel.addRange(r);
        } catch {
          // ignore selection restoration issues
        }
      }
    }
  };

  const copyCredentialsBatch = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>,
    label: string,
    opts?: {
      withGroupHeaders?: boolean;
      withMeta?: boolean;
      mode?: 'supply' | 'audit';
      strictSupply?: boolean;
      skipAutoMarkRead?: boolean;
    },
  ) => {
    if (items.length === 0) {
      notify('error', '当前无可复制内容');
      return;
    }
    const mode = opts?.mode ?? credCopyMode;
    const withMeta = opts?.withMeta ?? credCopyWithMeta;
    const payload = buildSupplyBatchPayload(items, {
      mode,
      strictSupply: opts?.strictSupply ?? true,
      withGroupHeaders: opts?.withGroupHeaders ?? credCopyWithHeaders,
      withMeta,
    });
    if (!payload.text.trim()) {
      notify(
        'error',
        mode === 'supply' && payload.skippedCount > 0
          ? `所选 ${payload.skippedCount} 条记录均不符合表单批量粘贴格式（请用行内分段复制或切换到「对账模式」）`
          : '当前无可复制内容',
      );
      return;
    }
    const ok = await writeTextToClipboard(payload.text);
    if (!ok) {
      notify('error', '浏览器剪贴板写入失败，请用鼠标框选后按 Ctrl+C 复制');
      return;
    }
    const copiedList = (payload.includedItems.length > 0 ? payload.includedItems : items) as NonNullable<
      ClusterHighlightsResponse['credentials']
    >;
    const skipNote =
      mode === 'supply' && payload.skippedCount > 0 ? `（自动跳过 ${payload.skippedCount} 条非合规/多框项）` : '';
    const unreadSecrets = Array.from(
      new Set(copiedList.filter((c) => !c.is_harvested && c.secret?.trim()).map((c) => c.secret.trim())),
    );
    if (autoMarkReadOnCopy && !opts?.skipAutoMarkRead && unreadSecrets.length > 0) {
      setLastAutoMarked({ label, secrets: unreadSecrets });
      await setCredentialsHarvestState(
        unreadSecrets,
        true,
        `已复制 ${label}${skipNote}，并自动标为已读 (${unreadSecrets.length} 条)`,
      );
    } else {
      notify('success', `已复制 ${label}${skipNote}`);
    }
  };

  const copySingleCredentialField = async (
    value: string,
    fieldLabel: string,
    opts?: { itemForMarkRead?: NonNullable<ClusterHighlightsResponse['credentials']>[number] },
  ) => {
    const clean = (value || '').trim();
    if (!clean) {
      notify('error', `当前记录缺少${fieldLabel}`);
      return;
    }
    const ok = await writeTextToClipboard(clean);
    if (!ok) {
      notify('error', '浏览器剪贴板写入失败');
      return;
    }
    const target = opts?.itemForMarkRead;
    if (autoMarkReadOnCopy && target && !target.is_harvested && target.secret?.trim()) {
      const sec = target.secret.trim();
      setLastAutoMarked({ label: fieldLabel, secrets: [sec] });
      await setCredentialsHarvestState([sec], true, `已复制${fieldLabel}，并自动标为已读`);
    } else {
      notify('success', `已复制${fieldLabel}`);
    }
  };

  const triggerJsonFileDownload = (fileName: string, jsonText: string) => {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1200);
  };

  const downloadVertexJsonBatch = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>,
    opts?: { batchLabel?: string },
  ) => {
    const validSa = items
      .map((c) => ({ item: c, parsed: parseVertexCredential(c) }))
      .filter((x) => x.parsed.subtype === 'adc_json' && x.parsed.valid);
    if (validSa.length === 0) {
      notify('error', '当前无可导出的有效 Vertex ADC JSON');
      return;
    }
    if (validSa.length > 15) {
      const confirmed = window.confirm(
        `即将连续下载 ${validSa.length} 个 .json 服务账号文件，若浏览器提示是否允许多文件下载请点击允许，是否继续？`,
      );
      if (!confirmed) return;
    }
    for (let i = 0; i < validSa.length; i++) {
      triggerJsonFileDownload(validSa[i].parsed.fileName, validSa[i].parsed.prettyJson);
      if (i < validSa.length - 1) {
        await new Promise((r) => window.setTimeout(r, 140));
      }
    }
    const unreadSecrets = Array.from(
      new Set(validSa.filter((x) => !x.item.is_harvested && x.item.secret?.trim()).map((x) => x.item.secret.trim())),
    );
    const exportAction = opts?.batchLabel ? `已${opts.batchLabel}导出` : '已导出';
    const triggerAction = opts?.batchLabel ? `已触发${opts.batchLabel}导出` : '已触发导出';
    if (autoMarkReadOnCopy && unreadSecrets.length > 0) {
      setLastAutoMarked({ label: `下载 Vertex JSON (${validSa.length} 个)`, secrets: unreadSecrets });
      await setCredentialsHarvestState(
        unreadSecrets,
        true,
        `${exportAction} ${validSa.length} 个 Vertex JSON 文件，并自动标为已读 (${unreadSecrets.length} 条)`,
      );
    } else {
      notify('success', `${triggerAction} ${validSa.length} 个 Vertex JSON 文件（可直接多选上传）`);
    }
  };

  const setCredentialsHarvestState = async (
    secrets: string[],
    harvested: boolean,
    customSuccessMsg?: string,
  ) => {
    const cleanSecrets = Array.from(new Set(secrets.map((s) => (s || '').trim()).filter(Boolean)));
    if (cleanSecrets.length === 0) return;
    setMarkingHarvested(true);
    const secretSet = new Set(cleanSecrets);
    setIntel((prev) =>
      prev
        ? {
            ...prev,
            credentials: prev.credentials.map((c) =>
              secretSet.has((c.secret || '').trim()) ? { ...c, is_harvested: harvested } : c,
            ),
          }
        : prev,
    );
    try {
      await apiFetch(
        harvested ? '/api/sessions/credentials/harvest' : '/api/sessions/credentials/unharvest',
        {
          method: 'POST',
          body: JSON.stringify({ secrets: cleanSecrets }),
        },
      );
      notify(
        'success',
        customSuccessMsg ||
          (harvested
            ? `已将 ${cleanSecrets.length} 条记录设为已读`
            : `已将 ${cleanSecrets.length} 条记录恢复为未读`),
      );
      void loadHubData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await loadHubData();
    } finally {
      setMarkingHarvested(false);
    }
  };

  const handleResetHarvested = async () => {
    setMarkingHarvested(true);
    setIntel((prev) =>
      prev
        ? {
            ...prev,
            credentials: prev.credentials.map((c) => ({ ...c, is_harvested: false })),
          }
        : prev,
    );
    try {
      await apiFetch('/api/sessions/credentials/harvest', { method: 'DELETE' });
      setLastAutoMarked(null);
      notify('success', '已重置全部已读标记');
      await loadHubData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await loadHubData();
    } finally {
      setMarkingHarvested(false);
    }
  };

  const handleAddToRotationPool = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>[number][],
  ) => {
    if (items.length === 0) return;
    setRotationSubmitting(true);
    try {
      const res = await apiFetch<{
        added: unknown[];
        skipped: Array<{ cred_key_hash: string; reason: string }>;
        failed: Array<{ cred_key_hash: string; error: string }>;
        warnings: string[];
        status: CredentialRotationPoolStatus;
      }>('/api/sessions/credentials/rotation-pool/add', {
        method: 'POST',
        body: JSON.stringify({
          items: items.map((it) => ({
            id: it.id,
            source: it.source,
            kind: it.kind,
            provider_group: it.provider_group,
            label: it.label,
            domain: it.domain,
            username: it.username,
            secret: it.secret,
            note: it.note,
            is_harvested: it.is_harvested,
            ai_tag: it.ai_tag,
          })),
        }),
      });
      setRotationPoolStatus(res.status);
      if (res.added.length > 0) {
        const extra = [
          res.skipped.length > 0 ? `跳过 ${res.skipped.length}` : '',
          res.failed.length > 0 ? `失败 ${res.failed.length}（${res.failed[0].error}）` : '',
        ]
          .filter(Boolean)
          .join('，');
        notify(
          'success',
          `已将 ${res.added.length} 条凭据加入 New API 隔离轮转池（${res.status.group}）${extra ? `，${extra}` : ''}，新任务将优先消耗该轮转链`,
        );
      } else if (res.skipped.length > 0 && res.failed.length === 0) {
        notify('success', `所选凭据已在轮转池中（${res.skipped[0].reason}）`);
      } else if (res.failed.length > 0) {
        notify(
          'error',
          `加入轮转池失败：${res.failed[0].error}${res.failed.length > 1 ? ` 等 ${res.failed.length} 条` : ''}`,
        );
      }
      await Promise.all([loadHubData(), onRefresh()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRotationSubmitting(false);
    }
  };

  const handleRemoveFromRotationPool = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>[number][],
  ) => {
    if (items.length === 0) return;
    setRotationSubmitting(true);
    try {
      const hashes = items.map((it) => it.rotation_entry?.cred_key_hash).filter((h): h is string => Boolean(h));
      const res = await apiFetch<{
        removed: number;
        warnings: string[];
        status: CredentialRotationPoolStatus;
      }>('/api/sessions/credentials/rotation-pool/remove', {
        method: 'POST',
        body: JSON.stringify({
          ...(hashes.length > 0 ? { cred_key_hashes: hashes } : {}),
          items: items.map((it) => ({
            secret: it.secret,
            domain: it.domain,
            username: it.username,
          })),
        }),
      });
      setRotationPoolStatus(res.status);
      notify(
        'success',
        `已从 New API 轮转池移出 ${res.removed} 条渠道${res.warnings.length > 0 ? `（${res.warnings[0]}）` : ''}`,
      );
      await Promise.all([loadHubData(), onRefresh()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRotationSubmitting(false);
    }
  };

  const handleSyncRotationPool = async () => {
    setSyncingRotationPool(true);
    try {
      const res = await apiFetch<{
        synced: number;
        active: number;
        disabled: number;
        deleted: number;
        cleaned_exhausted?: number;
        invalidated?: number;
        archived?: number;
        status: CredentialRotationPoolStatus;
      }>('/api/sessions/credentials/rotation-pool/sync', {
        method: 'POST',
      });
      setRotationPoolStatus(res.status);
      const extra =
        (res.cleaned_exhausted || 0) > 0
          ? ` · 已清耗尽死渠道 ${res.cleaned_exhausted}（标失效 ${res.invalidated || 0}）`
          : '';
      notify(
        'success',
        `轮转池状态已同步：活跃 ${res.active} · 禁用 ${res.disabled} · 已删 ${res.deleted}${extra}`,
      );
      await Promise.all([loadHubData(), onRefresh()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingRotationPool(false);
    }
  };

  const handleUpdateAutoPoolConfig = async (
    patch: Partial<NonNullable<CredentialRotationPoolStatus['auto_pool_config']>>,
  ) => {
    setSavingAutoPoolCfg(true);
    try {
      const next = await apiFetch<CredentialRotationPoolStatus>('/api/sessions/credentials/rotation-pool/auto-config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      setRotationPoolStatus(next);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAutoPoolCfg(false);
    }
  };

  const handleTriggerAutoEnlist = async () => {
    setEnlistingAutoPool(true);
    try {
      const res = await apiFetch<{
        added: unknown[];
        skipped: Array<{ cred_key_hash: string; reason: string }>;
        failed: Array<{ cred_key_hash: string; error: string }>;
        cleaned_exhausted?: number;
        invalidated?: number;
        status: CredentialRotationPoolStatus;
      }>('/api/sessions/credentials/rotation-pool/auto-enlist', {
        method: 'POST',
        body: JSON.stringify({ max_per_run: 30, ignore_enabled: true }),
      });
      setRotationPoolStatus(res.status);
      notify(
        'success',
        `官方 DeepSeek 扫池完成：新增 ${res.added.length} · 跳过 ${res.skipped.length} · 失败 ${res.failed.length}${(res.cleaned_exhausted || 0) > 0 ? ` · 清死渠道 ${res.cleaned_exhausted}` : ''}`,
      );
      await Promise.all([loadHubData(), onRefresh()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setEnlistingAutoPool(false);
    }
  };

  const loadArchivedCredentials = useCallback(async () => {
    setLoadingArchivedCreds(true);
    try {
      const res = await apiFetch<{ items: NonNullable<ClusterHighlightsResponse['credentials']> }>(
        '/api/sessions/credentials/archived',
      );
      setArchivedCredentials(res.items || []);
    } catch {
      // preserve state on transient failure
    } finally {
      setLoadingArchivedCreds(false);
    }
  }, []);
  loadArchivedCredentialsRef.current = loadArchivedCredentials;

  useEffect(() => {
    void loadArchivedCredentials();
  }, [loadArchivedCredentials]);

  useEffect(() => {
    if ((tab === 'credentials' && credVaultMode === 'archived') || tab === 'accounts' || tab === 'slack') {
      void loadArchivedCredentials();
    }
  }, [tab, credVaultMode, loadArchivedCredentials]);

  const handleInspectPoolToken = useCallback((token: string) => {
    setTab('credentials');
    setCredLookupQuery(token);
    setCredLookupModalOpen(true);
    window.setTimeout(() => {
      credLookupInputRef.current?.focus();
    }, 80);
  }, []);

  const handleLocateActiveCredential = useCallback(
    (item: NonNullable<ClusterHighlightsResponse['credentials']>[number]) => {
      if (isAccountPoolCredential(item) || isSlackTokenCredential(item)) {
        setTab(isAccountPoolCredential(item) ? 'accounts' : 'slack');
        setHighlightedCredId(item.id);
        if (highlightCredTimerRef.current) {
          window.clearTimeout(highlightCredTimerRef.current);
        }
        highlightCredTimerRef.current = window.setTimeout(() => {
          setHighlightedCredId('');
        }, 3800);
        window.setTimeout(() => {
          document.querySelector(`[data-cred-id="${item.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 90);
        return;
      }
      setCredVaultMode('active');
      if (search.trim()) setSearch('');
      if (nodeFilter && !(item.sources || []).some((s) => s.node_id === nodeFilter || s.node_name === nodeFilter)) {
        setNodeFilter('');
      }
      const pGroup = inferProviderKey(item);
      if (onlySupplyProviders && !CORE_SUPPLY_GROUP_SET.has(pGroup)) {
        updateOnlySupplyProviders(false);
      }
      if (hideNonAiMisc && isNonAiMiscCredential(item)) {
        updateHideNonAiMisc(false);
      }
      if (credProviderFilter !== 'all' && credProviderFilter !== pGroup) {
        setCredProviderFilter('all');
      }
      const tier = getEffectiveCredTier(item);
      if (credTierFilter !== 'all' && credTierFilter !== tier) {
        setCredTierFilter('all');
      }
      if (tier === 'invalid' && hideInvalidCredentials) {
        updateHideInvalidCredentials(false);
      }
      if (isMockCredItem(item) && hideMockCredentials) {
        updateHideMockCredentials(false);
      }
      if (hideOpenAiBonusRisk && isOpenAiCreditsBonusHighRisk(item)) {
        updateHideOpenAiBonusRisk(false);
      }
      if (credReadFilter === 'unread' && item.is_harvested) {
        updateCredReadFilter('all');
      } else if (credReadFilter === 'read' && !item.is_harvested) {
        updateCredReadFilter('all');
      }
      setCollapsedCredGroups((prev) => ({ ...prev, [pGroup]: false }));
      setHighlightedCredId(item.id);
      if (highlightCredTimerRef.current) {
        window.clearTimeout(highlightCredTimerRef.current);
      }
      highlightCredTimerRef.current = window.setTimeout(() => {
        setHighlightedCredId('');
      }, 3800);
      window.setTimeout(() => {
        const el = document.querySelector(`[data-cred-id="${item.id}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
          document.getElementById(`cred-group-${pGroup}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 90);
    },
    [
      search,
      nodeFilter,
      credProviderFilter,
      onlySupplyProviders,
      hideNonAiMisc,
      inferProviderKey,
      credTierFilter,
      hideInvalidCredentials,
      hideMockCredentials,
      hideOpenAiBonusRisk,
      credReadFilter,
      getEffectiveCredTier,
      isMockCredItem,
    ],
  );

  const handleDismissCredentials = async (
    targets: NonNullable<ClusterHighlightsResponse['credentials']>,
    label: string,
    opts?: { skipConfirm?: boolean; purgeOnly?: boolean; fromArchived?: boolean },
  ) => {
    if (targets.length === 0) return;
    const purgeOnly = Boolean(opts?.purgeOnly);
    const fromArchived = opts?.fromArchived !== undefined ? opts.fromArchived : credVaultMode === 'archived';
    if (!opts?.skipConfirm && (targets.length > 1 || purgeOnly)) {
      const msg = purgeOnly
        ? fromArchived
          ? `确认彻底抹除${label}（共 ${targets.length} 条）的归档明文快照？\n\n抹除后不再占用历史归档库列表，但仍永久保留 SHA-256 防回流哈希，旧 VPS 同步绝不会重复引入。`
          : `确认彻底清理${label}（共 ${targets.length} 条）并仅保留防重哈希？\n\n清理后不会进入「历史归档库」（不污染已交付账本），同时永久保留 SHA-256 防回流哈希，后续同步绝不会再出现，也不再参与全量验活。`
        : `确认将${label}（共 ${targets.length} 条）移入「历史归档库」？\n\n归档后将在主控加密保存独立快照（旧 VPS 退订也不丢），且后续旧节点同步绝不会再回流到当前活跃池。`;
      if (!window.confirm(msg)) return;
    }
    setDismissingCredentials(true);
    const idSet = new Set(targets.map((c) => c.id));
    if (fromArchived) {
      setArchivedCredentials((prev) => prev.filter((c) => !idSet.has(c.id)));
    } else {
      setIntel((prev) =>
        prev
          ? {
              ...prev,
              credentials: prev.credentials.filter((c) => !idSet.has(c.id)),
            }
          : prev,
      );
    }
    try {
      const endpoint =
        purgeOnly && fromArchived ? '/api/sessions/credentials/purge-archived' : '/api/sessions/credentials/dismiss';
      const res = await apiFetch<{
        ok: boolean;
        archived_credentials: number;
        dismissed_credentials: number;
      }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(
          purgeOnly && fromArchived
            ? { items: targets }
            : { items: targets, purge_only: purgeOnly },
        ),
      });
      setSelectedCredIds((prev) => {
        const next = { ...prev };
        for (const id of idSet) delete next[id];
        return next;
      });
      window.getSelection()?.removeAllRanges();
      notify(
        'success',
        purgeOnly
          ? fromArchived
            ? `已彻底抹除 ${targets.length} 条归档明文（防回流哈希继续生效）`
            : `已彻底清理 ${targets.length} 条凭据（仅留防重哈希，不占历史归档库）`
          : `已移入历史归档库 ${targets.length} 条（当前归档库共 ${res.archived_credentials} 条）`,
      );
      await Promise.all([
        loadHubData(),
        fromArchived || credVaultMode === 'archived' || isAccountPoolCredential(targets[0])
          ? loadArchivedCredentials()
          : Promise.resolve(),
      ]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await Promise.all([
        loadHubData(),
        fromArchived || credVaultMode === 'archived' || isAccountPoolCredential(targets[0])
          ? loadArchivedCredentials()
          : Promise.resolve(),
      ]);
    } finally {
      setDismissingCredentials(false);
    }
  };

  const handleRestoreDismissed = async (
    targets?: NonNullable<ClusterHighlightsResponse['credentials']>,
    label?: string,
  ) => {
    const isPartial = Boolean(targets && targets.length > 0);
    const count = isPartial ? targets!.length : archivedCredentials.length || intel?.totals?.archived_credentials || 0;
    if (count <= 0) return;
    if (!isPartial || count > 1) {
      const ok = window.confirm(
        isPartial
          ? `确认将${label || '所选记录'}（共 ${count} 条）移回「当前活跃池」吗？`
          : `确认将「历史归档库」中的全部 ${count} 条凭据移回「当前活跃池」吗？`,
      );
      if (!ok) return;
    }
    setDismissingCredentials(true);
    try {
      const res = await apiFetch<{ ok: boolean; restored: number }>('/api/sessions/credentials/restore-dismissed', {
        method: 'POST',
        body: JSON.stringify(
          isPartial
            ? {
                items: targets!.map((c) => ({
                  secret: c.secret,
                  domain: c.domain,
                  username: c.username,
                })),
              }
            : {},
        ),
      });
      if (isPartial) {
        const idSet = new Set(targets!.map((c) => c.id));
        setSelectedCredIds((prev) => {
          const next = { ...prev };
          for (const id of idSet) delete next[id];
          return next;
        });
        window.getSelection()?.removeAllRanges();
      }
      notify('success', `已将 ${res.restored} 条凭据移回当前活跃池`);
      await Promise.all([loadHubData(), loadArchivedCredentials()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDismissingCredentials(false);
    }
  };

  const computeSelectedCredIds = useCallback((): string[] => {
    const container = plaintextBoxRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer) && !range.intersectsNode(container)) {
      return [];
    }
    const ids: string[] = [];
    const rows = container.querySelectorAll<HTMLElement>('[data-cred-id]');
    rows.forEach((row) => {
      const textSpan = row.querySelector<HTMLElement>('[data-cred-text]');
      if (!textSpan || !sel.containsNode(textSpan, true)) return;
      const sub = document.createRange();
      sub.selectNodeContents(textSpan);
      const endsBeforeOrAtStart = range.compareBoundaryPoints(Range.START_TO_END, sub) <= 0;
      const startsAfterOrAtEnd = range.compareBoundaryPoints(Range.END_TO_START, sub) >= 0;
      if (!endsBeforeOrAtStart && !startsAfterOrAtEnd) {
        const id = row.getAttribute('data-cred-id');
        if (id) ids.push(id);
      }
    });
    return ids;
  }, []);

  const handlePlaintextNativeCopy = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const ids = computeSelectedCredIds();
    if (ids.length === 0) return;
    const picked = ids
      .map((id) => visibleCredById.get(id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (picked.length === 0) return;
    // Allow partial substring drag copy inside a single revealed non-JSON secret
    const selStr = window.getSelection()?.toString().trim() || '';
    const isPartialSingleReveal =
      revealSecrets &&
      picked.length === 1 &&
      selStr.length > 0 &&
      selStr.length < (picked[0].secret || '').trim().length &&
      picked[0].secret.includes(selStr);

    if (!isPartialSingleReveal) {
      const payload = buildSupplyBatchPayload(picked, {
        mode: credCopyMode,
        strictSupply: false,
        withGroupHeaders: false,
        withMeta: credCopyMode === 'audit' ? credCopyWithMeta : false,
      });
      if (payload.text.trim() && e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', payload.text);
      }
    }
    const unreadSecrets = Array.from(
      new Set(picked.filter((c) => !c.is_harvested && c.secret?.trim()).map((c) => c.secret.trim())),
    );
    if (autoMarkReadOnCopy && unreadSecrets.length > 0) {
      setLastAutoMarked({ label: `鼠标框选 (${picked.length} 条)`, secrets: unreadSecrets });
      void setCredentialsHarvestState(
        unreadSecrets,
        true,
        `已按 Ctrl+C 复制 ${picked.length} 条${credCopyMode === 'supply' ? '（表单纯格式）' : ''}并自动标为已读`,
      );
    }
  };

  const filteredHighlights = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (intel?.highlights || []).filter((h) => {
      if (nodeFilter && h.node_id !== nodeFilter) return false;
      if (onlyTables && !h.has_table) return false;
      if (!q) return true;
      return (
        h.title.toLowerCase().includes(q) ||
        h.content.toLowerCase().includes(q) ||
        h.node_name.toLowerCase().includes(q) ||
        h.task_name.toLowerCase().includes(q)
      );
    });
  }, [intel?.highlights, onlyTables, search]);

  const effectiveMainSeg = activeSession.kind === 'main' ? (activeSession.seg ?? currentMainSeg) : 0;

  const visibleActivities = useMemo(
    () => activities.filter((a) => a.kind !== 'usage' && belongsToChannel(a, activeSession, currentMainSeg)),
    [activities, activeSession, currentMainSeg],
  );

  const activeIndex = taskSummaries.get(activeTaskKey);

  const activeNodeName = activeTask
    ? activeIndex?.node_name || nodeMap.get(activeTask.nodeId)?.name || activeTask.nodeId
    : '';

  const activeModelSummary = useMemo(() => {
    if (!taskLlm) return '';
    const byId = new Map(taskLlm.available_profiles.map((p) => [p.id, p]));
    const hit =
      (taskLlm.active_llm_profile_id ? byId.get(taskLlm.active_llm_profile_id) : undefined) ||
      (taskLlm.llm_profile_ids[0] ? byId.get(taskLlm.llm_profile_ids[0]) : undefined) ||
      taskLlm.available_profiles.find((p) => p.is_default);
    if (hit) return `${hit.name} (${hit.model})`;
    if (taskLlm.llm_profile_ids.length > 0) return `专属链 [${taskLlm.llm_profile_ids.join('→')}]`;
    return '节点默认 LLM 池';
  }, [taskLlm]);

  const broadcastMode = checkedList.length > 0;

  const changeTaskState = async (action: TaskAction) => {
    if (!activeTask || pendingAction) return;
    const { nodeId, taskId } = activeTask;
    setPendingAction(action);
    try {
      await apiFetch(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/action`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      notify('success', `${activeNodeName} · ${activeIndex?.task_name || taskId} 已${actionLabels[action]}`);
      setConfirmStop(false);
      await Promise.all([refreshIndex(), onRefresh()]);
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error));
    } finally {
      setPendingAction(null);
    }
  };

  const handleForceComplete = async () => {
    if (!activeTask || forceCompleting) return;
    const { nodeId, taskId } = activeTask;
    setForceCompleting(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        mode: 'api_instant' | 'chat_fallback';
        completed: boolean;
        constraint_added: boolean;
        total_active_intents: number;
        cancelled_intents: number;
        open_goals_found: number;
        deleted_open_goals: number;
        planner_wakeup_attempted?: boolean;
        background_wakeup_queued?: boolean;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/force-complete`, {
        method: 'POST',
        body: JSON.stringify({ async_wakeup: true }),
      });
      const taskLabel = `${activeNodeName} · ${activeIndex?.task_name || taskId}`;
      if (res.completed) {
        const wakeupHint = res.planner_wakeup_attempted ? ' · 已自动唤醒 Planner' : '';
        notify(
          'success',
          `${taskLabel} 已结单完成（移除 ${res.deleted_open_goals} 条未完成目标 · 终止 ${res.cancelled_intents} 条意图${wakeupHint}，已触发状态钩子）`,
        );
      } else if (res.background_wakeup_queued) {
        notify(
          'success',
          `${taskLabel} 已移除 ${res.deleted_open_goals} 条未完成目标并终止 ${res.cancelled_intents} 条意图，后台正在执行引擎唤醒与终态落盘`,
        );
      } else if (res.mode === 'api_instant') {
        notify(
          'success',
          `${taskLabel} 已移除 ${res.deleted_open_goals} 条未完成目标并软终止 ${res.cancelled_intents} 条意图，等待引擎落入已完成状态`,
        );
      } else {
        notify(
          'success',
          `${taskLabel} 已发起结单（终止意图 ${res.cancelled_intents}/${res.total_active_intents} 并通知 Planner）`,
        );
      }
      setConfirmForceComplete(false);
      void Promise.all([refreshIndex(), onRefresh()]);
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error));
    } finally {
      setForceCompleting(false);
    }
  };

  const handleDrainClose = async () => {
    if (!activeTask || drainClosing) return;
    const { nodeId, taskId } = activeTask;
    setDrainClosing(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        mode: 'native_drain' | 'legacy_api_drain';
        status: string;
        draining: boolean;
        completed: boolean;
        cancelled_intents: number;
        deleted_open_goals: number;
        active_intents_remaining: number;
        timeout_minutes: number;
        message?: string;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/drain-close`, {
        method: 'POST',
        body: JSON.stringify({ timeout_minutes: drainTimeoutMin }),
      });
      const taskLabel = `${activeNodeName} · ${activeIndex?.task_name || taskId}`;
      if (res.completed) {
        notify(
          'success',
          `${taskLabel} 当前无在跑意图，已直接完成结单（作废排队 ${res.cancelled_intents} 条 · 移除目标 ${res.deleted_open_goals} 条）`,
        );
      } else {
        const timeoutTip = res.timeout_minutes > 0 ? `，兜底超时 ${res.timeout_minutes} 分钟` : '，不设超时直至自然结束';
        notify(
          'success',
          `${taskLabel} 已进入「收尾排水模式」：作废排队 ${res.cancelled_intents} 条，等待剩余 ${res.active_intents_remaining} 条在跑意图跑完即自动转「已完成」${timeoutTip}`,
        );
      }
      setConfirmDrainClose(false);
      void Promise.all([refreshIndex(), onRefresh()]);
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error));
    } finally {
      setDrainClosing(false);
    }
  };

  const machineSlots = useMemo(() => {
    const activeByNode = new Map<string, TaskSummary[]>();
    const allByNode = new Map<string, TaskSummary[]>();
    for (const task of taskSummaries.values()) {
      const allList = allByNode.get(task.node_id) || [];
      allList.push(task);
      allByNode.set(task.node_id, allList);
      if (canonicalTaskStatus(task.task_status) === 'running' || task.needs_human_decision) {
        const list = activeByNode.get(task.node_id) || [];
        list.push(task);
        activeByNode.set(task.node_id, list);
      }
    }

    const customIdx = new Map<string, number>();
    machineCustomOrder.forEach((id, idx) => customIdx.set(id, idx));

    const rawSlots = nodes.map((node, defaultIdx) => {
      const snapshot = snapshots.get(node.id);
      const online = node.status === 'online' || node.status === 'running' || Boolean(snapshot && !snapshot.sync_error);
      const known = Boolean(online && snapshot && !snapshot.sync_error);
      const allTasks = allByNode.get(node.id) || [];
      const tasks = activeByNode.get(node.id) || [];
      const runningCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'running').length;
      const pausedCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'paused').length;
      const doneCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'done').length;
      const failedCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'failed').length;
      const decisionCount = allTasks.filter((t) => t.needs_human_decision).length;
      const baseRank = customIdx.has(node.id) ? customIdx.get(node.id)! : 1000 + defaultIdx;
      return {
        node,
        snapshot,
        online,
        known,
        tasks,
        allTasks,
        runningCount,
        pausedCount,
        doneCount,
        failedCount,
        decisionCount,
        baseRank,
      };
    });

    return [...rawSlots].sort((a, b) => {
      if (machineSortMode === 'running-first') {
        const score = (x: typeof a) => {
          if (x.runningCount > 0) return 0;
          if (x.decisionCount > 0 || x.pausedCount > 0) return 1;
          if (x.online) return 2;
          return 3;
        };
        const diff = score(a) - score(b);
        if (diff !== 0) return diff;
        if (b.runningCount !== a.runningCount) return b.runningCount - a.runningCount;
      } else if (machineSortMode === 'idle-first') {
        const score = (x: typeof a) => {
          if (x.online && x.known && x.runningCount === 0 && x.pausedCount === 0) return 0;
          if (x.online && x.runningCount === 0) return 1;
          if (x.runningCount > 0) return 2;
          return 3;
        };
        const diff = score(a) - score(b);
        if (diff !== 0) return diff;
      }
      return a.baseRank - b.baseRank;
    });
  }, [taskSummaries, snapshots, nodes, machineCustomOrder, machineSortMode]);

  const groupedByNode = useMemo(() => {
    const map = new Map<
      string,
      { nodeId: string; nodeName: string; items: SessionIndexRecord[]; online: boolean }
    >();
    const onlineByNode = new Map<string, boolean>();
    machineSlots.forEach((slot) => onlineByNode.set(slot.node.id, slot.online));

    for (const s of filteredSessions) {
      let grp = map.get(s.node_id);
      if (!grp) {
        grp = {
          nodeId: s.node_id,
          nodeName: s.node_name || s.node_id,
          items: [],
          online: onlineByNode.get(s.node_id) ?? true,
        };
        map.set(s.node_id, grp);
      }
      grp.items.push(s);
    }

    // Include 0-task machines (e.g. newly onboarded idle nodes) when not filtering by task status or keyword
    if (!statusFilter && !search.trim()) {
      for (const slot of machineSlots) {
        if (nodeFilter && slot.node.id !== nodeFilter) continue;
        if (!map.has(slot.node.id)) {
          map.set(slot.node.id, {
            nodeId: slot.node.id,
            nodeName: slot.node.name || slot.node.id,
            items: [],
            online: slot.online,
          });
        }
      }
    }

    const slotRank = new Map<string, number>();
    machineSlots.forEach((slot, idx) => slotRank.set(slot.node.id, idx));
    return Array.from(map.values()).sort((a, b) => {
      const ra = slotRank.has(a.nodeId) ? slotRank.get(a.nodeId)! : 999;
      const rb = slotRank.has(b.nodeId) ? slotRank.get(b.nodeId)! : 999;
      return ra - rb;
    });
  }, [filteredSessions, machineSlots, nodeFilter, search, statusFilter]);

  const handleDropMachineCard = useCallback(
    (targetNodeId: string, sourceNodeIdOverride?: string) => {
      const srcId = sourceNodeIdOverride || draggingNodeId;
      setDraggingNodeId(null);
      setDragOverNodeId(null);
      if (!srcId || srcId === targetNodeId) return;
      const currentIds = machineSlots.map((s) => s.node.id);
      const fromIdx = currentIds.indexOf(srcId);
      const toIdx = currentIds.indexOf(targetNodeId);
      if (fromIdx < 0 || toIdx < 0) return;
      const next = [...currentIds];
      next.splice(fromIdx, 1);
      next.splice(toIdx, 0, srcId);
      saveMachineCustomOrder(next);
      updateMachineSortMode('custom');
    },
    [draggingNodeId, machineSlots, saveMachineCustomOrder, updateMachineSortMode],
  );

  const enabledStatusHooksCount = useMemo(
    () => statusHookRules.filter((r) => r.enabled).length,
    [statusHookRules],
  );

  const selectHookIntoDraft = useCallback((rule: StatusHookRuleRecord) => {
    setCreatingCustomHook(false);
    setSelectedHookId(rule.id);
    setHookDraftName(rule.name);
    setHookDraftFrom(rule.from_status);
    setHookDraftTo(rule.to_status);
    setHookDraftEnabled(rule.enabled);
    setHookDraftPrompt(rule.prompt);
    setHookDraftAutoCollect(rule.auto_collect_after);
    setHookDraftSkipManual(rule.skip_manual_action);
  }, []);

  const loadStatusHooksData = useCallback(
    async (preserveSelection = true) => {
      try {
        const res = await apiFetch<{ rules: StatusHookRuleRecord[]; logs: StatusHookLogRecord[] }>(
          '/api/sessions/status-hooks',
        );
        const list = res.rules || [];
        setStatusHookRules(list);
        setStatusHookLogs(res.logs || []);
        if (list.length > 0 && !creatingCustomHook) {
          const hit = preserveSelection ? list.find((r) => r.id === selectedHookId) || list[0] : list[0];
          if (hit) selectHookIntoDraft(hit);
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    },
    [creatingCustomHook, notify, selectHookIntoDraft, selectedHookId],
  );

  const openStatusHooksModal = async () => {
    setStatusHooksModalOpen(true);
    await loadStatusHooksData(true);
  };

  const handleToggleHookRuleQuick = async (rule: StatusHookRuleRecord, nextEnabled: boolean) => {
    try {
      const res = await apiFetch<{ rule: StatusHookRuleRecord; rules: StatusHookRuleRecord[] }>(
        '/api/sessions/status-hooks',
        {
          method: 'POST',
          body: JSON.stringify({
            id: rule.id,
            name: rule.name,
            from_status: rule.from_status,
            to_status: rule.to_status,
            enabled: nextEnabled,
            prompt: rule.prompt,
            auto_collect_after: rule.auto_collect_after,
            skip_manual_action: rule.skip_manual_action,
          }),
        },
      );
      setStatusHookRules(res.rules || []);
      if (selectedHookId === rule.id && !creatingCustomHook) {
        setHookDraftEnabled(nextEnabled);
      }
      notify('success', `${nextEnabled ? '已启用' : '已关闭'}规则「${rule.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveHookDraft = async () => {
    if (!hookDraftPrompt.trim()) {
      notify('error', '请填写状态切换后自动发送给主 Agent 的提示词');
      return;
    }
    setSavingHookRule(true);
    try {
      const res = await apiFetch<{ rule: StatusHookRuleRecord; rules: StatusHookRuleRecord[] }>(
        '/api/sessions/status-hooks',
        {
          method: 'POST',
          body: JSON.stringify({
            id: creatingCustomHook ? undefined : selectedHookId,
            name: hookDraftName.trim() || `${statusLabels[hookDraftFrom] || hookDraftFrom} → ${statusLabels[hookDraftTo] || hookDraftTo}`,
            from_status: hookDraftFrom,
            to_status: hookDraftTo,
            enabled: hookDraftEnabled,
            prompt: hookDraftPrompt.trim(),
            auto_collect_after: hookDraftAutoCollect,
            skip_manual_action: hookDraftSkipManual,
          }),
        },
      );
      setStatusHookRules(res.rules || []);
      selectHookIntoDraft(res.rule);
      notify('success', `已保存规则「${res.rule.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingHookRule(false);
    }
  };

  const handleDeleteCustomHook = async (id: string) => {
    try {
      const res = await apiFetch<{ rules: StatusHookRuleRecord[] }>(
        `/api/sessions/status-hooks/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      const list = res.rules || [];
      setStatusHookRules(list);
      if (list.length > 0) selectHookIntoDraft(list[0]);
      notify('success', '已删除自定义状态触发规则');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveHookPromptAsTemplate = async () => {
    if (!hookDraftPrompt.trim()) {
      notify('error', '当前提示词为空');
      return;
    }
    const tplName = (hookDraftName.trim() || '状态自动指令模板').slice(0, 40);
    try {
      const res = await apiFetch<{ templates: BroadcastTemplateRecord[] }>(
        '/api/sessions/broadcast-templates',
        {
          method: 'POST',
          body: JSON.stringify({
            name: tplName,
            content: hookDraftPrompt.trim(),
            is_default: false,
          }),
        },
      );
      setBroadcastTemplates(res.templates || []);
      notify('success', `已将当前提示词保存至模板库「${tplName}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearHookLogs = async () => {
    try {
      await apiFetch('/api/sessions/status-hooks-logs', { method: 'DELETE' });
      setStatusHookLogs([]);
      notify('success', '已清空自动触发历史记录');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const nodePicker = (
    <select aria-label="节点筛选" value={nodeFilter} onChange={(e) => setNodeFilter(e.target.value)}
      className={`${SELECT_CLS} min-w-0 h-8 px-1.5 text-xs`}>
      <option value="">全部节点</option>
      {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
    </select>
  );
  const searchInput = (
    <div className="relative min-w-0 flex-1">
      <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
      <input type="search" aria-label="筛选子机或任务" value={search}
        onChange={(e) => setSearch(e.target.value)} placeholder="筛选子机或任务"
        className={`${INPUT_CLS} h-8 pl-8 text-xs`} />
    </div>
  );

  const runningSessionsCount = useMemo(
    () => sessionsIndex.filter((s) => canonicalTaskStatus(s.task_status) === 'running').length,
    [sessionsIndex],
  );
  const showBatchCheckboxes = batchSelectOpen || broadcastMode;

  return (
    <CredentialPoolBadgeProvider
      activeCredentials={intel?.credentials}
      archivedCredentials={archivedCredentials}
      onInspectToken={handleInspectPoolToken}
      onAfterIngest={async () => {
        await Promise.all([loadHubData(), loadArchivedCredentials()]);
      }}
      notify={notify}
    >
    <div className="space-y-3">
      {/* Unified Single-Row Apple-Style Top Bar */}
      <div className="bg-surface border border-line rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {[
            { id: 'chat' as HubTab, label: '会话', count: sessionsIndex.length },
            { id: 'credentials' as HubTab, label: '凭据', count: intel ? apiActiveCredsCount : undefined },
            { id: 'accounts' as HubTab, label: '账号', count: intel ? activeAccountItems.length : undefined },
            { id: 'slack' as HubTab, label: 'Slack', count: intel ? activeSlackItems.length : undefined },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-3 py-1.5 rounded-lg font-medium transition-colors flex items-center gap-1.5 ${
                tab === t.id ? 'bg-subtle text-ink border border-line-strong' : 'text-ink-muted hover:bg-subtle/60 hover:text-ink border border-transparent'
              }`}
            >
              <span>{t.label}</span>
              {t.count !== undefined && (
                <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                  {t.count}
                </span>
              )}
            </button>
          ))}
          {(tab === 'highlights' || tab === 'archive') && (
            <span className="px-2.5 py-1 rounded-lg bg-subtle text-ink border border-line-strong text-xs font-medium inline-flex items-center gap-1.5">
              <span>{tab === 'highlights' ? '汇报汇总' : '历史检索'}</span>
              <button
                type="button"
                onClick={() => setTab('chat')}
                className="text-ink-muted hover:text-ink"
                title="返回会话"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          {tab === 'highlights' && (
            <>
              <div className="w-36">{nodePicker}</div>
              <div className="w-48">{searchInput}</div>
            </>
          )}

          {tab === 'chat' && (
            <button
              type="button"
              disabled={sessionsIndex.length === 0}
              onClick={openBroadcastModal}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Megaphone className="w-3.5 h-3.5" /> 群发
            </button>
          )}

          {tab === 'credentials' && onOpenProbeModels && (
            <button
              type="button"
              onClick={onOpenProbeModels}
              className={`h-8 min-w-[88px] px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
              title="前往设置各平台验活模型"
            >
              <Cpu className="w-3.5 h-3.5" /> 验活模型
            </button>
          )}

          <button
            type="button"
            disabled={collecting || nodes.length === 0}
            onClick={() => void handleCollectAll()}
            className={`px-2.5 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            title="立即同步节点会话与最新凭据"
          >
            <FolderSync className={`w-3.5 h-3.5 ${collecting ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{collecting ? '同步中…' : '同步'}</span>
          </button>

          <details
            className="relative"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
            }}
          >
            <summary
              aria-label="更多操作"
              className={`cursor-pointer list-none h-8 w-8 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
              title="自动指令、同步范围、汇报与历史检索"
            >
              <MoreHorizontal className="w-4 h-4" />
            </summary>
            <div
              className="absolute z-30 right-0 mt-1.5 w-48 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
              onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
            >
              <button
                type="button"
                onClick={() => void openStatusHooksModal()}
                className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
              >
                <span className="inline-flex items-center gap-2">
                  <Zap className="w-3.5 h-3.5 text-brand-fg" /> 自动指令
                </span>
                {enabledStatusHooksCount > 0 && (
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    {enabledStatusHooksCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                disabled={nodes.length === 0}
                onClick={() => {
                  setAutoSyncIntervalDraft(cluster?.auto_sync?.interval_sec || 30);
                  setCollectModalOpen(true);
                }}
                className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
              >
                <Sliders className="w-3.5 h-3.5 text-ink-muted" /> 同步范围设置
              </button>
              <button
                type="button"
                onClick={() => {
                  const sel = window.getSelection()?.toString().trim() || '';
                  setTab('credentials');
                  if (sel) setCredLookupQuery(sel);
                  setCredLookupModalOpen(true);
                  window.setTimeout(() => {
                    credLookupInputRef.current?.focus();
                  }, 80);
                }}
                className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
              >
                <Search className="w-3.5 h-3.5 text-ink-muted" /> 凭据查重与补录
              </button>
              <div className="my-1 border-t border-line" />
              <button
                type="button"
                onClick={() => setTab('highlights')}
                className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
              >
                <span className="inline-flex items-center gap-2">
                  <Sparkles className="w-3.5 h-3.5 text-ink-muted" /> 汇报汇总
                </span>
                {intel && intel.highlights.length > 0 && (
                  <span className="font-mono text-[10px] text-ink-muted tabular-nums">
                    {intel.highlights.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('archive');
                  void handleArchiveSearch();
                }}
                className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
              >
                <Archive className="w-3.5 h-3.5 text-ink-muted" /> 历史检索
              </button>
              {tab === 'chat' && (
                <>
                  <div className="my-1 border-t border-line" />
                  <button
                    type="button"
                    onClick={() => {
                      setWideFocus(false);
                      setBatchSelectOpen((v) => !v);
                    }}
                    className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Archive className="w-3.5 h-3.5 text-ink-muted" /> 批量选择与清理
                    </span>
                    {showBatchCheckboxes && <span className="text-[10px] text-brand-fg">开启</span>}
                  </button>
                </>
              )}
            </div>
          </details>
        </div>
      </div>

      {/* Tab 1 (Default): B1 Machine Group Containers + Clean Right Conversation Pane */}
      {tab === 'chat' && (
        <div className="bg-surface border border-line rounded-xl overflow-hidden flex flex-col md:flex-row md:h-[calc(100vh-146px)] md:min-h-[560px]">
          {/* Left Pane: B1 Distinct Machine Containers with Nested Independent Task Cards */}
          {!wideFocus && (
          <div className="w-full md:w-[300px] xl:w-[320px] shrink-0 border-b md:border-b-0 md:border-r border-line flex flex-col min-h-0 bg-canvas/30">
            <div className="p-3 border-b border-line space-y-2.5 shrink-0 text-xs">
              {/* Segmented Status Switcher: 运行中 | 全部任务 */}
              <div className="grid grid-cols-2 rounded-lg bg-subtle border border-line p-0.5">
                <button
                  type="button"
                  onClick={() => setStatusFilter('running')}
                  className={`py-1 rounded-md text-xs font-medium transition-colors tabular-nums ${
                    statusFilter === 'running'
                      ? 'bg-surface text-ink shadow-2xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  运行中 ({runningSessionsCount})
                </button>
                <button
                  type="button"
                  onClick={() => setStatusFilter('')}
                  className={`py-1 rounded-md text-xs font-medium transition-colors tabular-nums ${
                    statusFilter === ''
                      ? 'bg-surface text-ink shadow-2xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  全部任务 ({sessionsIndex.length})
                </button>
              </div>

              {/* Single Search Input + On-Demand Filter Popover Toggle */}
              <div className="flex items-center gap-1.5">
                <div className="flex-1 min-w-0">{searchInput}</div>
                <button
                  type="button"
                  onClick={() => setLeftFilterOpen((v) => !v)}
                  className={`h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-lg transition-colors ${
                    leftFilterOpen || nodeFilter || (statusFilter && statusFilter !== 'running')
                      ? 'border border-brand bg-brand-soft text-brand-fg'
                      : BTN_SECONDARY
                  }`}
                  title="筛选、排序与旧任务选择"
                >
                  <Sliders className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Progressive Disclosure: Advanced Filters, Sort & Old-Task Picker */}
              {leftFilterOpen && (
                <div className="pt-2 border-t border-line space-y-2 text-[11px]">
                  <div className="grid grid-cols-3 gap-1">
                    {nodePicker}
                    <select
                      aria-label="状态筛选"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                      className={`${SELECT_CLS} min-w-0 h-8 px-1 text-xs`}
                    >
                      <option value="">全部状态</option>
                      {(
                        [
                          { value: 'running', label: '运行中' },
                          { value: 'done', label: '已完成' },
                          { value: 'paused', label: '已暂停' },
                          { value: 'stopped', label: '已停止' },
                          { value: 'failed', label: '失败' },
                          { value: 'queued', label: '排队中' },
                        ] as const
                      ).map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="任务排序"
                      value={sort === 'node' ? 'created-desc' : sort}
                      onChange={(e) => setSort(e.target.value)}
                      className={`${SELECT_CLS} min-w-0 h-8 px-1 text-xs`}
                    >
                      <option value="created-desc">最新优先</option>
                      <option value="created-asc">最早优先</option>
                      <option value="runtime-desc">耗时最长</option>
                      <option value="runtime-asc">耗时最短</option>
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">子机排序</span>
                    <div className="inline-flex items-center rounded-md bg-surface border border-line p-0.5">
                      {(
                        [
                          { id: 'running-first', label: '运行优先' },
                          { id: 'idle-first', label: '空闲优先' },
                          { id: 'custom', label: '拖拽' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => updateMachineSortMode(m.id)}
                          className={`px-2 py-0.5 rounded transition-colors ${
                            machineSortMode === m.id
                              ? 'bg-primary text-primary-ink font-medium'
                              : 'text-ink-secondary hover:text-ink'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1 text-ink-muted">
                      <span>每机保留</span>
                      <input
                        type="number"
                        min={0}
                        max={20}
                        value={keepRecentPerNode}
                        onChange={(e) => setKeepRecentPerNode(Math.max(0, Math.min(20, Number(e.target.value) || 0)))}
                        className="w-9 h-6 px-1 text-center rounded border border-line bg-surface text-ink font-mono text-[11px]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const nextChecked: Record<string, { nodeId: string; taskId: string; label: string }> = {};
                          const nextExpanded: Record<string, boolean> = { ...expandedMachines };
                          let count = 0;
                          for (const g of groupedByNode) {
                            const completed = g.items
                              .filter((s) => ['done', 'stopped', 'failed'].includes(canonicalTaskStatus(s.task_status)))
                              .sort((a, b) => {
                                const ta = String(a.task_created_at || '');
                                const tb = String(b.task_created_at || '');
                                if (ta !== tb) return tb.localeCompare(ta);
                                return Number(b.task_id || 0) - Number(a.task_id || 0);
                              });
                            const older = completed.slice(keepRecentPerNode);
                            if (older.length > 0) {
                              nextExpanded[g.nodeId] = true;
                              for (const s of older) {
                                nextChecked[`${s.node_id}:${s.task_id}`] = {
                                  nodeId: s.node_id,
                                  taskId: s.task_id,
                                  label: `${s.node_name} #${s.task_id}`,
                                };
                                count++;
                              }
                            }
                          }
                          if (count === 0) {
                            notify('success', `各子机已完成任务均不超过 ${keepRecentPerNode} 项`);
                            return;
                          }
                          setExpandedMachines(nextExpanded);
                          setCheckedTargets(nextChecked);
                          setBatchSelectOpen(true);
                          notify('success', `已选中 ${count} 项历史任务，可点击「安全清理」进行预检`);
                        }}
                        className={`px-2 py-0.5 ${BTN_SECONDARY}`}
                      >
                        选旧任务
                      </button>
                    </div>
                    {!nodeFilter && groupedByNode.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const allOpen = groupedByNode.every((g) => expandedMachines[g.nodeId] ?? true);
                          const next: Record<string, boolean> = {};
                          for (const g of groupedByNode) next[g.nodeId] = !allOpen;
                          setExpandedMachines(next);
                        }}
                        className="text-brand-fg hover:underline shrink-0"
                      >
                        {groupedByNode.every((g) => expandedMachines[g.nodeId] ?? true) ? '全部折叠' : '全部展开'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* On-Demand Batch Action Bar (Only visible when user enables batch mode or selects items) */}
              {showBatchCheckboxes && (
                <div className="pt-2 border-t border-line space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={
                          filteredSessions.length > 0 &&
                          filteredSessions.every((s) => Boolean(checkedTargets[`${s.node_id}:${s.task_id}`]))
                        }
                        onChange={(e) => {
                          if (e.target.checked) {
                            const next = { ...checkedTargets };
                            for (const s of filteredSessions) {
                              next[`${s.node_id}:${s.task_id}`] = {
                                nodeId: s.node_id,
                                taskId: s.task_id,
                                label: `${s.node_name} #${s.task_id}`,
                              };
                            }
                            setCheckedTargets(next);
                          } else {
                            setCheckedTargets({});
                          }
                        }}
                      />
                      <span>全选 ({checkedList.length}/{filteredSessions.length})</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setCheckedTargets({});
                        setBatchSelectOpen(false);
                      }}
                      className="text-ink-muted hover:text-ink"
                    >
                      完成
                    </button>
                  </div>
                  {checkedList.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={archiving}
                        onClick={() =>
                          void handleArchiveTargets(
                            checkedList.map((c) => ({ node_id: c.nodeId, task_id: c.taskId })),
                          )
                        }
                        className={`px-2 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <Archive className="w-3 h-3" /> {archiving ? '归档中' : '归档'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setSafeDeleteTargets(
                            checkedList.map((c) => ({ node_id: c.nodeId, task_id: c.taskId })),
                          )
                        }
                        className="px-2 py-1 rounded-lg border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-300 inline-flex items-center gap-1 transition-colors"
                      >
                        <Trash2 className="w-3 h-3" /> 安全清理
                      </button>
                      <label
                        className="inline-flex items-center gap-1 text-ink-muted cursor-pointer ml-auto"
                        title="归档时同时包含 Worker 会话"
                      >
                        <input
                          type="checkbox"
                          checked={includeWorkersOnArchive}
                          onChange={(e) => setIncludeWorkersOnArchive(e.target.checked)}
                        />
                        含 Worker
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2.5 max-h-80 md:max-h-none">
              {groupedByNode.length === 0 ? (
                <div className="py-14 px-4 text-center text-xs text-ink-muted space-y-2.5">
                  <div>{sessionsIndex.length ? '无符合条件的任务' : '暂无会话记录'}</div>
                  <button
                    type="button"
                    disabled={collecting || nodes.length === 0}
                    onClick={() => void handleCollectAll()}
                    className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                  >
                    <FolderSync className="w-3.5 h-3.5" /> 同步节点会话
                  </button>
                </div>
              ) : (
                groupedByNode.map((group) => {
                  const hasItems = group.items.length > 0;
                  const allNodeChecked =
                    hasItems &&
                    group.items.every((s) => Boolean(checkedTargets[`${s.node_id}:${s.task_id}`]));
                  const forceOpen = Boolean(nodeFilter) || Boolean(search.trim());
                  const isOpen = forceOpen || (expandedMachines[group.nodeId] ?? true);
                  const grpRunning = group.items.filter(
                    (s) => canonicalTaskStatus(s.task_status) === 'running',
                  ).length;
                  const grpAlert = group.items.filter((s) => hasTaskAttention(s)).length;
                  const containsActive = group.items.some(
                    (s) => activeTask?.nodeId === s.node_id && activeTask?.taskId === s.task_id,
                  );
                  const isDraggingRow = draggingNodeId === group.nodeId;
                  const isDragOverRow = dragOverNodeId === group.nodeId && draggingNodeId !== group.nodeId;

                  return (
                    <div
                      key={group.nodeId}
                      className={`rounded-xl border p-2 space-y-1.5 transition-colors ${
                        isDragOverRow
                          ? 'border-brand border-dashed bg-brand-soft/20'
                          : containsActive
                            ? 'border-line-strong bg-surface/90'
                            : 'border-line bg-surface/50'
                      } ${isDraggingRow ? 'opacity-50' : ''}`}
                    >
                      {/* Machine Container Header (Distinct from Task Cards) */}
                      <div
                        role="button"
                        tabIndex={0}
                        draggable
                        onDragStart={(e) => {
                          setDraggingNodeId(group.nodeId);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', group.nodeId);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dragOverNodeId !== group.nodeId) setDragOverNodeId(group.nodeId);
                        }}
                        onDragLeave={() => {
                          if (dragOverNodeId === group.nodeId) setDragOverNodeId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromData = e.dataTransfer.getData('text/plain');
                          handleDropMachineCard(group.nodeId, fromData || undefined);
                        }}
                        onDragEnd={() => {
                          setDraggingNodeId(null);
                          setDragOverNodeId(null);
                        }}
                        onClick={() => {
                          if (forceOpen) return;
                          setExpandedMachines((prev) => ({
                            ...prev,
                            [group.nodeId]: !(prev[group.nodeId] ?? true),
                          }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (!forceOpen) {
                              setExpandedMachines((prev) => ({
                                ...prev,
                                [group.nodeId]: !(prev[group.nodeId] ?? true),
                              }));
                            }
                          }
                        }}
                        className="group/hdr px-1.5 pt-0.5 pb-1.5 border-b border-line/70 flex items-center justify-between gap-2 text-xs cursor-pointer select-none"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {showBatchCheckboxes && (
                            <input
                              type="checkbox"
                              disabled={!hasItems}
                              checked={allNodeChecked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setCheckedTargets((prev) => {
                                  const next = { ...prev };
                                  for (const s of group.items) {
                                    const k = `${s.node_id}:${s.task_id}`;
                                    if (checked) {
                                      next[k] = {
                                        nodeId: s.node_id,
                                        taskId: s.task_id,
                                        label: `${s.node_name} #${s.task_id}`,
                                      };
                                    } else {
                                      delete next[k];
                                    }
                                  }
                                  return next;
                                });
                              }}
                              className="shrink-0 cursor-pointer disabled:opacity-30"
                              title={`选择 ${group.nodeName} 下的全部任务`}
                            />
                          )}
                          <Server className={`w-3.5 h-3.5 shrink-0 ${group.online ? 'text-brand-fg' : 'text-rose-500'}`} />
                          <span className="font-mono font-semibold text-brand-fg truncate text-[12px]" title={group.nodeName}>
                            {group.nodeName}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0 text-[10px] tabular-nums">
                          {!group.online ? (
                            <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-500 font-medium">离线</span>
                          ) : grpAlert > 0 ? (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500 font-medium inline-flex items-center gap-0.5">
                              <AlertTriangle className="w-2.5 h-2.5" /> {grpAlert}
                            </span>
                          ) : grpRunning === 0 && !hasItems ? (
                            <span className="text-emerald-500 font-medium">空闲</span>
                          ) : null}
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-subtle text-ink-muted font-mono">
                            {group.items.length} 任务
                            {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                          </span>
                        </div>
                      </div>

                      {/* Nested Independent Task Cards */}
                      {isOpen && (
                        <div className="space-y-1.5 pt-0.5">
                          {!hasItems ? (
                            <div className="px-2 py-2 flex items-center justify-between gap-2 text-[11px] text-ink-muted rounded-lg bg-subtle/40">
                              <span>暂无任务 · 空闲待命</span>
                              {group.online && onQuickCreateTask && (
                                <button
                                  type="button"
                                  onClick={() => onQuickCreateTask()}
                                  className={`px-2 py-0.5 text-[11px] inline-flex items-center gap-0.5 shrink-0 ${BTN_SECONDARY}`}
                                >
                                  <Plus className="w-3 h-3" /> 新建
                                </button>
                              )}
                            </div>
                          ) : (
                            group.items.map((s) => {
                              const key = `${s.node_id}:${s.task_id}`;
                              const isActive =
                                activeTask?.nodeId === s.node_id && activeTask?.taskId === s.task_id;
                              const isChecked = Boolean(checkedTargets[key]);
                              const hasDraft = Boolean((draftTextByTask[key] || '').trim());
                              const flagged = hasTaskAttention(s);
                              const st = canonicalTaskStatus(s.task_status);
                              const isMuted = st === 'done' || st === 'stopped';
                              return (
                                <div
                                  key={key}
                                  onClick={() =>
                                    !isActive &&
                                    setActiveTask({
                                      nodeId: s.node_id,
                                      taskId: s.task_id,
                                      taskName: s.task_name,
                                    })
                                  }
                                  title={`子机: ${s.node_name} · 任务 #${s.task_id} · 入 ${fmtTokens(s.input_tokens)} / 缓 ${fmtTokens(s.cache_read_tokens)} / 出 ${fmtTokens(s.output_tokens)}`}
                                  className={`group/task px-2.5 py-2 rounded-lg border cursor-pointer transition-all flex items-start gap-2 text-xs ${
                                    isActive
                                      ? 'bg-brand-soft/45 border-brand/50 ring-1 ring-brand/15'
                                      : isMuted
                                        ? 'bg-subtle/30 border-transparent hover:border-line opacity-75 hover:opacity-100'
                                        : 'bg-subtle/60 border-transparent hover:border-line-strong'
                                  }`}
                                >
                                  {showBatchCheckboxes && (
                                    <input
                                      type="checkbox"
                                      aria-label={`选择 ${s.node_name} · ${s.task_name} #${s.task_id}`}
                                      className="mt-0.5 shrink-0 cursor-pointer"
                                      checked={isChecked}
                                      onClick={(e) => e.stopPropagation()}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        setCheckedTargets((prev) => {
                                          const next = { ...prev };
                                          if (checked) {
                                            next[key] = {
                                              nodeId: s.node_id,
                                              taskId: s.task_id,
                                              label: `${s.node_name} #${s.task_id}`,
                                            };
                                          } else {
                                            delete next[key];
                                          }
                                          return next;
                                        });
                                      }}
                                    />
                                  )}
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex items-center justify-between gap-1.5">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="font-mono text-[11px] text-ink-muted shrink-0">#{s.task_id}</span>
                                        <span className="truncate font-semibold text-ink">
                                          {s.task_name || '未命名任务'}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <StatusBadge status={s.task_status || 'unknown'} label={statusLabels[s.task_status]} />
                                        {['done', 'stopped', 'failed'].includes(st) && (
                                          <button
                                            type="button"
                                            title="安全删除此任务（保留凭据与战果报告）"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setSafeDeleteTargets([
                                                {
                                                  node_id: s.node_id,
                                                  task_id: s.task_id,
                                                  node_name: s.node_name,
                                                  task_name: s.task_name,
                                                  task_status: s.task_status,
                                                },
                                              ]);
                                            }}
                                            className="opacity-0 group-hover/task:opacity-100 p-0.5 rounded text-ink-muted hover:text-rose-500 transition-opacity"
                                          >
                                            <Trash2 className="w-3 h-3" />
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    <div className="flex items-center justify-between gap-1.5 text-[11px] text-ink-muted tabular-nums">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="px-1.5 py-0.5 rounded bg-surface/80 border border-line/60 font-mono text-[10px] text-ink-secondary truncate">
                                          Worker {s.active_worker_count}/{s.worker_count}
                                        </span>
                                        {hasDraft && (
                                          <span className="px-1 rounded bg-amber-500/15 text-amber-600 dark:text-amber-300 text-[10px] shrink-0">
                                            草稿
                                          </span>
                                        )}
                                        {flagged && (
                                          <span className="px-1 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px] shrink-0">
                                            {s.needs_human_decision ? '待拍板' : '需关注'}
                                          </span>
                                        )}
                                      </div>
                                      <span className="shrink-0 font-mono text-[10.5px]">
                                        {formatTaskRuntime(taskRuntimeSeconds(s, now))}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
          )}

          {/* Right Pane: Strictly Isolated Single-Task Workspace (Expanded Ratio + Standalone Zoom) */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0 max-md:h-[78vh] bg-canvas/30">
            {!activeTask ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-xs text-ink-muted space-y-2">
                <MessageSquare className="w-8 h-8 opacity-40" />
                <div>从左侧选择任务查看会话、调用记录与模型配置</div>
                {wideFocus && (
                  <button
                    type="button"
                    onClick={() => toggleWideFocus(false)}
                    className={`mt-2 px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Minimize2 className="w-3.5 h-3.5" /> 显示列表
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Single-Line Clean Right Workspace Header (Style B1) */}
                <div className="px-4 py-2.5 border-b border-line bg-surface flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => toggleWideFocus()}
                      className={`h-7 w-7 inline-flex items-center justify-center rounded-lg shrink-0 ${BTN_SECONDARY}`}
                      title={wideFocus ? '展开左侧子机列表' : '收起左侧列表'}
                    >
                      {wideFocus ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                    </button>

                    <span
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-brand-soft/60 border border-brand/20 text-brand-fg font-mono font-medium truncate max-w-44 shrink-0"
                      title={activeNodeName}
                    >
                      <Server className="w-3 h-3 shrink-0" />
                      <span className="truncate">{activeNodeName}</span>
                    </span>
                    <span className="text-ink-muted/50">/</span>
                    <strong
                      className="truncate max-w-[200px] xl:max-w-[280px] text-ink font-semibold"
                      title={`${activeIndex?.task_name || activeTask.taskName || '未命名任务'} · #${activeTask.taskId}`}
                    >
                      #{activeTask.taskId} {activeIndex?.task_name || activeTask.taskName || '未命名任务'}
                    </strong>

                    {/* Clean Inline Channel Switcher: 主 Agent | Planner | Worker */}
                    <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 gap-0.5">
                      <button
                        type="button"
                        onClick={() => setActiveSession({ kind: 'main', seg: currentMainSeg })}
                        className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${
                          activeSession.kind === 'main'
                            ? 'bg-surface text-ink font-medium shadow-2xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        主 Agent{mainSegments.length > 1 ? ` #${effectiveMainSeg}` : ''}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveSession({ kind: 'plan' })}
                        className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${
                          activeSession.kind === 'plan'
                            ? 'bg-surface text-ink font-medium shadow-2xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        Planner
                      </button>
                      {intents.length > 0 && (
                        <select
                          aria-label="选择 Worker"
                          value={activeSession.kind === 'intent' ? activeSession.intentId : ''}
                          onChange={(e) => {
                            const iid = e.target.value;
                            if (!iid) {
                              setActiveSession({ kind: 'main', seg: currentMainSeg });
                              return;
                            }
                            const hit = intents.find((it) => String(it.id) === iid);
                            setActiveSession({
                              kind: 'intent',
                              intentId: iid,
                              title: String(hit?.title || hit?.description || `Worker #${iid}`),
                            });
                          }}
                          className={`h-6 text-xs bg-transparent border-0 rounded-md px-1.5 max-w-[140px] focus:outline-none cursor-pointer ${
                            activeSession.kind === 'intent'
                              ? 'bg-surface text-ink font-medium'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          <option value="">Worker ({intents.length})</option>
                          {intents.map((it) => (
                            <option key={String(it.id)} value={String(it.id)}>
                              #{String(it.id)} {String(it.title || it.description || '')}
                            </option>
                          ))}
                        </select>
                      )}
                      {activeSession.kind === 'audit' && (
                        <span className="px-2 py-1 rounded-md bg-surface text-ink font-medium whitespace-nowrap">
                          系统审计
                        </span>
                      )}
                    </div>
                    {dirLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin text-ink-muted shrink-0" />}
                  </div>

                  {/* Right Actions: 实时状态 + 子面板 + 「⋯」菜单（收纳暂停/结单/停止/分段/模型/审计/来源） */}
                  <div className="flex items-center gap-2 shrink-0">
                    {hasMore && (
                      <button
                        type="button"
                        disabled={histLoading}
                        onClick={() => void loadHistory(earliestCursor, true)}
                        className="text-brand-fg hover:underline whitespace-nowrap"
                      >
                        更早历史
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={histSource === 'archive'}
                      onClick={() => setLiveStreamEnabled((v) => !v)}
                      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs whitespace-nowrap shrink-0 transition-colors ${
                        histSource === 'archive'
                          ? 'text-ink-muted'
                          : liveStreamEnabled
                            ? 'text-emerald-500 hover:bg-emerald-500/10'
                            : 'text-amber-500 hover:bg-amber-500/10'
                      }`}
                      title="点击切换实时更新"
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          histSource === 'archive'
                            ? 'bg-zinc-500'
                            : liveStreamEnabled
                              ? 'bg-emerald-500'
                              : 'bg-amber-500'
                        }`}
                      />
                      <span>{histSource === 'archive' ? '归档只读' : liveStreamEnabled ? '实时' : '已暂停刷新'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setReportDrawerOpen(true)}
                      className={`h-8 min-w-[72px] px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                      title="查看当前任务报告"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" /> 报告
                    </button>

                    <button
                      type="button"
                      onClick={() => jumpNativeTaskPanel(activeTask.nodeId, activeTask.taskId)}
                      className={`px-2.5 py-1.5 inline-flex items-center gap-1.5 whitespace-nowrap ${BTN_SECONDARY}`}
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> 子面板
                    </button>

                    <details
                      className="relative"
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                      }}
                    >
                      <summary
                        aria-label="任务操作菜单"
                        className={`cursor-pointer list-none h-8 w-8 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
                        title="任务控制与更多操作"
                      >
                        <MoreHorizontal className="w-4 h-4" />
                      </summary>
                      <div
                        className="absolute z-30 right-0 mt-1.5 w-52 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                        onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                      >
                        {activeIndex && (
                          <div className="px-3 py-1.5 text-[11px] text-ink-muted border-b border-line mb-1 flex items-center justify-between">
                            <span>{statusLabels[activeIndex.task_status] || activeIndex.task_status}</span>
                            <span className="font-mono tabular-nums">{formatTaskRuntime(taskRuntimeSeconds(activeIndex, now))}</span>
                          </div>
                        )}
                        {activeIndex?.task_status === 'running' && (
                          <button
                            type="button"
                            disabled={Boolean(pendingAction)}
                            onClick={() => void changeTaskState('pause')}
                            className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle disabled:opacity-40"
                          >
                            {pendingAction === 'pause' ? '暂停中…' : '暂停任务'}
                          </button>
                        )}
                        {activeIndex?.task_status === 'paused' && (
                          <button
                            type="button"
                            disabled={Boolean(pendingAction)}
                            onClick={() => void changeTaskState('resume')}
                            className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle disabled:opacity-40"
                          >
                            {pendingAction === 'resume' ? '恢复中…' : '继续任务'}
                          </button>
                        )}
                        {activeIndex && ['running', 'paused', 'queued', 'pending'].includes(activeIndex.task_status) && (
                          <>
                            {activeIndex.task_status === 'running' && (
                              <button
                                type="button"
                                disabled={Boolean(pendingAction) || forceCompleting || drainClosing}
                                onClick={() => setConfirmDrainClose(true)}
                                className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle text-sky-600 dark:text-sky-400 disabled:opacity-40"
                                title="作废排队中的低价值意图并禁止 Planner 新派任务，放行当前在跑 Worker 跑完后自动落为已完成"
                              >
                                {drainClosing ? '启动收尾中…' : '跑完当前即结单'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={Boolean(pendingAction) || forceCompleting || drainClosing}
                              onClick={() => setConfirmForceComplete(true)}
                              className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle text-amber-600 dark:text-amber-400 disabled:opacity-40"
                            >
                              {forceCompleting ? '结单中…' : '强制结单'}
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(pendingAction) || forceCompleting}
                              onClick={() => setConfirmStop(true)}
                              className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle text-rose-600 dark:text-rose-400 disabled:opacity-40"
                            >
                              停止任务
                            </button>
                            <div className="my-1 border-t border-line" />
                          </>
                        )}
                        <button
                          type="button"
                          className="flex items-center justify-between w-full text-left px-3 py-2 rounded-lg hover:bg-subtle"
                          onClick={() => {
                            setTaskViewTab('llm_config');
                            void loadTaskLlm(activeTask.nodeId, activeTask.taskId);
                          }}
                        >
                          <span>任务模型</span>
                          <span className="font-mono text-[10px] text-ink-muted truncate max-w-[96px]">
                            {activeModelSummary || '默认'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle"
                          onClick={() => setTaskViewTab('llm_records')}
                        >
                          模型调用记录
                        </button>
                        <button
                          type="button"
                          className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle"
                          onClick={() => setTaskViewTab('task_intel')}
                        >
                          任务战果
                        </button>
                        <button
                          type="button"
                          className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle"
                          onClick={() => setActiveSession({ kind: 'audit' })}
                        >
                          系统审计日志
                        </button>
                        <div className="my-1 border-t border-line" />
                        {mainSegments.length > 1 && (
                          <div className="px-3 py-1.5 space-y-1">
                            <div className="text-[10px] text-ink-muted">切换主 Agent 分段</div>
                            <div className="flex flex-wrap gap-1">
                              {mainSegments.map((seg) => (
                                <button
                                  key={seg.seq}
                                  type="button"
                                  onClick={() => setActiveSession({ kind: 'main', seg: seg.seq })}
                                  className={`px-2 py-0.5 rounded font-mono text-[11px] border ${
                                    activeSession.kind === 'main' && seg.seq === effectiveMainSeg
                                      ? 'bg-primary text-primary-ink border-primary'
                                      : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                                  }`}
                                >
                                  #{seg.seq}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={dirLoading || Boolean(dirError)}
                          onClick={() => void handleNewMainSegment()}
                          className="block w-full text-left px-3 py-2 rounded-lg hover:bg-subtle disabled:opacity-40"
                        >
                          新建主 Agent 分段
                        </button>
                        <button
                          type="button"
                          onClick={() => setDataSource((d) => (d === 'auto' ? 'archive' : 'auto'))}
                          className="flex items-center justify-between w-full text-left px-3 py-2 rounded-lg hover:bg-subtle"
                        >
                          <span>数据来源</span>
                          <span className="text-[11px] text-ink-muted">
                            {dataSource === 'auto' ? '直连优先' : '本地归档'}
                          </span>
                        </button>
                        <a
                          className="block px-3 py-2 rounded-lg hover:bg-subtle"
                          href={withTokenQuery(`/api/sessions/archive/export?node_id=${encodeURIComponent(activeTask.nodeId)}&task_id=${encodeURIComponent(activeTask.taskId)}&format=md`)}
                        >
                          导出 Markdown
                        </a>
                      </div>
                    </details>
                  </div>
                </div>

                {taskViewTab === 'chat' && taskPendingScopes.length > 0 && (
                  <div className="px-3 py-2 border-b border-amber-500/35 bg-amber-500/10 text-xs shrink-0 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-amber-800 dark:text-amber-200 min-w-0">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span className="font-semibold shrink-0">
                          待授权测试范围 ({taskPendingScopes.length} 条)：
                        </span>
                        <span className="font-mono text-[11px] truncate max-w-md">
                          {taskPendingScopes
                            .slice(0, 3)
                            .map((x) => x.value)
                            .join(', ')}
                          {taskPendingScopes.length > 3 ? ` 等共 ${taskPendingScopes.length} 条` : ''}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={decidingTaskScope}
                          onClick={() => void handleApproveAllActiveTaskScopes()}
                          className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[11px] font-medium"
                        >
                          {decidingTaskScope ? '处理中…' : `一键全部批准 (${taskPendingScopes.length})`}
                        </button>
                        <button
                          type="button"
                          onClick={() => setTaskPendingScopesExpanded((v) => !v)}
                          className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                        >
                          {taskPendingScopesExpanded ? '收起逐条' : '展开逐条处理'}
                        </button>
                        <button
                          type="button"
                          disabled={loadingTaskPendingScopes}
                          onClick={() => activeTask && void loadTaskPendingScopes(activeTask.nodeId, activeTask.taskId)}
                          className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3 h-3 ${loadingTaskPendingScopes ? 'animate-spin' : ''}`} />
                          刷新
                        </button>
                      </div>
                    </div>

                    {taskPendingScopesExpanded && (
                      <div className="max-h-52 overflow-y-auto rounded-lg border border-amber-500/30 bg-surface divide-y divide-line/60">
                        {taskPendingScopes.map((sc) => (
                          <div
                            key={sc.id}
                            className="px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-ink-secondary shrink-0">
                                {sc.kind || 'root_domain'}
                              </span>
                              <span className="font-mono text-ink truncate" title={sc.value}>
                                {sc.value}
                              </span>
                              <span className="text-ink-muted shrink-0 tabular-nums">命中 {sc.hits} 次</span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                disabled={decidingTaskScope}
                                onClick={() => void handleDecideSingleTaskScope(sc, 'approve')}
                                className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 disabled:opacity-40"
                              >
                                批准
                              </button>
                              <button
                                type="button"
                                disabled={decidingTaskScope}
                                onClick={() => void handleDecideSingleTaskScope(sc, 'dismiss')}
                                className="px-2 py-0.5 rounded border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 disabled:opacity-40"
                              >
                                忽略
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Keep the conversation mounted while inspecting task details. */}
                  <>
                    <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 min-h-0">
                      {histLoading && visibleActivities.length === 0 ? (
                        <div className="py-14 text-center text-xs text-ink-muted">正在加载任务会话记录...</div>
                      ) : visibleActivities.length === 0 ? (
                        <div className="py-14 text-center text-xs text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                          当前任务通道暂无活动记录。
                        </div>
                      ) : (
                        visibleActivities.map((act) => {
                          if (act.kind === 'usage') return null;
                          if (act.kind === 'user') {
                            return (
                              <div key={act.seq} className="flex justify-end">
                                <div className="max-w-[80%] rounded-xl bg-primary text-primary-ink px-4 py-2.5 text-xs">
                                  <div className="whitespace-pre-wrap break-words">{act.summary || act.detail}</div>
                                </div>
                              </div>
                            );
                          }
                          if (act.kind === 'tool_use' || act.kind === 'tool_result') {
                            const exp = expandedTools[act.seq];
                            return (
                              <div key={act.seq} className="border border-line rounded-lg bg-surface overflow-hidden">
                                <button
                                  type="button"
                                  onClick={() => void toggleToolDetail(act)}
                                  className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs hover:bg-subtle/60"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    {exp?.open ? (
                                      <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                                    ) : (
                                      <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                                    )}
                                    <Terminal className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                                    <span className="font-mono font-semibold text-ink shrink-0">
                                      {act.tool || act.kind}
                                    </span>
                                    <span className="font-mono text-ink-secondary truncate">{act.summary}</span>
                                  </div>
                                  <span className={`font-mono ${act.is_error ? 'text-rose-500' : 'text-emerald-500'}`}>
                                    {act.is_error ? '✗' : '✓'}
                                  </span>
                                </button>
                                {exp?.open && (
                                  <pre className="border-t border-line bg-terminal text-terminal-ink p-3 text-xs font-mono whitespace-pre-wrap break-all max-h-64 overflow-y-auto">
                                    {exp.loading ? '正在加载详情...' : exp.detail || act.detail || act.summary}
                                  </pre>
                                )}
                              </div>
                            );
                          }
                          if (['llm_switch', 'llm_failover', 'intercept_request'].includes(act.kind)) {
                            return (
                              <div
                                key={act.seq}
                                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs flex items-center gap-2"
                              >
                                <Cpu className="w-3.5 h-3.5 shrink-0" />
                                <span className="font-medium">[{act.kind}]</span>
                                {act.worker && <span className="font-mono text-ink-muted">{act.worker}</span>}
                                <span className="truncate">{act.summary}</span>
                              </div>
                            );
                          }
                          if (act.kind === 'thinking') {
                            return (
                              <div
                                key={act.seq}
                                className="border-l-2 border-line-strong pl-3 text-xs text-ink-muted italic whitespace-pre-wrap"
                              >
                                {act.summary}
                              </div>
                            );
                          }
                          return (
                            <div key={act.seq} className="bg-surface border border-line rounded-xl p-3.5 space-y-1.5">
                              <div className="text-[11px] text-ink-muted flex justify-between">
                                <span>
                                  {act.worker || 'mainagent'} · #{act.seq}
                                </span>
                                <span>{act.ts ? new Date(act.ts).toLocaleTimeString() : ''}</span>
                              </div>
                              <MarkdownContent content={act.detail || act.summary || ''} />
                            </div>
                          );
                        })
                      )}
                      <div ref={streamEndRef} />
                    </div>

                    {broadcastResults && (
                      <div className="mx-4 mb-2 border border-line bg-surface rounded-xl overflow-hidden text-xs shrink-0">
                        <div className="px-3 py-2 border-b border-line bg-subtle/50 flex items-center justify-between">
                          <span className="font-semibold text-ink">
                            群发执行回执（{broadcastResults.filter((r) => r.ok).length}/{broadcastResults.length} 成功）
                          </span>
                          <button
                            type="button"
                            onClick={() => setBroadcastResults(null)}
                            className="text-ink-muted hover:text-ink inline-flex items-center gap-1"
                          >
                            <X className="w-3.5 h-3.5" /> 收起
                          </button>
                        </div>
                        <div className="max-h-36 overflow-y-auto divide-y divide-line">
                          {broadcastResults.map((r, i) => (
                            <div key={i} className="px-3 py-2 flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="font-medium text-ink">
                                  {r.node_name} · #{r.task_id}
                                </div>
                                {r.error ? (
                                  <div className="text-rose-500 text-[11px]">{r.error}</div>
                                ) : (
                                  <div className="text-ink-secondary text-[11px] line-clamp-2 whitespace-pre-wrap">
                                    {r.reply || '已送达主 Agent 队列'}
                                  </div>
                                )}
                              </div>
                              <StatusBadge status={r.ok ? 'success' : 'failed'} label={r.ok ? '成功' : '失败'} />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Unified Composer (Broadcast uses isolated broadcastText; Single chat uses draftTextByTask[activeTaskKey]) */}
                    <div className="px-4 py-3 border-t border-line bg-surface space-y-2 shrink-0 text-xs">
                      {broadcastMode ? (
                        <>
                          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                              <span className="font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1 shrink-0">
                                <Megaphone className="w-3.5 h-3.5" /> 群发模式 · 已勾选 {checkedList.length} 个主 Agent
                              </span>
                              {checkedList.slice(0, 6).map((t) => (
                                <span
                                  key={`${t.nodeId}:${t.taskId}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-line text-[11px] text-ink"
                                >
                                  {t.label}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setCheckedTargets((prev) => {
                                        const next = { ...prev };
                                        delete next[`${t.nodeId}:${t.taskId}`];
                                        return next;
                                      })
                                    }
                                  >
                                    <X className="w-3 h-3 text-ink-muted hover:text-ink" />
                                  </button>
                                </span>
                              ))}
                              {checkedList.length > 6 && (
                                <span className="text-[11px] text-ink-muted">+{checkedList.length - 6} 项</span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={openBroadcastModal}
                                className="text-brand-fg hover:underline font-medium"
                              >
                                管理群发模板
                              </button>
                              <button
                                type="button"
                                onClick={() => setCheckedTargets({})}
                                className="text-ink-muted hover:text-ink"
                              >
                                清空勾选
                              </button>
                            </div>
                          </div>

                          {broadcastTemplates.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {broadcastTemplates.map((tpl) => {
                                const catMeta = BROADCAST_CATEGORY_META[tpl.category || 'custom'];
                                return (
                                  <button
                                    key={tpl.id}
                                    type="button"
                                    onClick={() => {
                                      applyBroadcastTemplate(tpl);
                                      composerRef.current?.focus();
                                    }}
                                    className={`px-2.5 py-0.5 rounded-full border text-[11px] inline-flex items-center gap-1.5 transition-colors ${
                                      selectedBroadcastTplId === tpl.id
                                        ? 'bg-brand-soft border-brand/40 text-brand-fg font-medium'
                                        : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                                    }`}
                                    title={`[${catMeta.label}] ${tpl.content}`}
                                  >
                                    <span className={`w-1.5 h-1.5 rounded-full ${catMeta.dot}`} />
                                    {tpl.name}
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {broadcastAttachments.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {broadcastAttachments.map((att) => (
                                <span
                                  key={att.id}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]"
                                >
                                  <Paperclip className="w-3 h-3" /> {att.original_name} ({formatBytes(att.size_bytes)})
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setBroadcastAttachments((prev) => prev.filter((x) => x.id !== att.id))
                                    }
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}

                          <div className="flex items-end gap-2">
                            <input
                              ref={broadcastFileRef}
                              type="file"
                              multiple
                              className="hidden"
                              onChange={(e) => void handleUploadBroadcastFiles(e.target.files)}
                            />
                            <button
                              type="button"
                              disabled={uploadingChat}
                              onClick={() => broadcastFileRef.current?.click()}
                              className={`h-9 px-3 flex items-center ${BTN_SECONDARY}`}
                              title="上传群发公共附件"
                            >
                              <Paperclip className={`w-4 h-4 ${uploadingChat ? 'animate-pulse' : ''}`} />
                            </button>
                            <textarea
                              ref={composerRef}
                              rows={2}
                              value={broadcastText}
                              onChange={(e) => setBroadcastText(e.target.value)}
                              onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSendBroadcast();
                                }
                              }}
                              placeholder={`向已勾选的 ${checkedList.length} 个任务主 Agent 并发群发指令（Ctrl + Enter 发送）...`}
                              className={`${TEXTAREA_CLS} text-xs resize-none min-h-[38px]`}
                            />
                            <button
                              type="button"
                              disabled={broadcastSending || uploadingChat || (!broadcastText.trim() && broadcastAttachments.length === 0)}
                              onClick={() => void handleSendBroadcast()}
                              className={`h-9 px-4 text-xs flex items-center gap-1.5 whitespace-nowrap ${BTN_ACCENT}`}
                            >
                              <Megaphone className="w-3.5 h-3.5" />
                              {broadcastSending ? '群发中...' : `并发群发 (${checkedList.length})`}
                            </button>
                          </div>
                        </>
                      ) : activeSession.kind === 'main' && histSource === 'live' ? (
                        <>
                          {chatAttachments.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {chatAttachments.map((att, i) => (
                                <span
                                  key={i}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]"
                                >
                                  <Paperclip className="w-3 h-3" /> {att.name}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setDraftAttsByTask((prev) => ({
                                        ...prev,
                                        [activeTaskKey]: (prev[activeTaskKey] || []).filter((_, idx) => idx !== i),
                                      }))
                                    }
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="relative rounded-2xl border border-line-strong bg-subtle/40 px-3.5 pt-2.5 pb-2 space-y-2 focus-within:border-brand/60 transition-colors">
                            {/* On-demand Quick Prompts Popover (Zero resting chip clutter) */}
                            {quickPromptsOpen && (
                              <div className="absolute bottom-full left-0 mb-2 w-full max-w-xl rounded-xl border border-line bg-surface shadow-2xl p-3 space-y-2.5 z-30 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-ink">快捷指令</span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setQuickPromptsOpen(false);
                                        openBroadcastModal();
                                      }}
                                      className="text-brand-fg hover:underline inline-flex items-center gap-1"
                                    >
                                      <Sliders className="w-3 h-3" /> 管理模板
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setQuickPromptsOpen(false)}
                                      className="p-0.5 text-ink-muted hover:text-ink"
                                    >
                                      <X className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                                <div className="flex flex-wrap gap-1.5 max-h-48 overflow-y-auto">
                                  {broadcastTemplates.map((tpl) => {
                                    const catMeta = BROADCAST_CATEGORY_META[tpl.category || 'custom'];
                                    return (
                                      <button
                                        key={tpl.id}
                                        type="button"
                                        onClick={() => {
                                          setActiveChatText(tpl.content);
                                          setQuickPromptsOpen(false);
                                          composerRef.current?.focus();
                                        }}
                                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-subtle border border-line text-[11px] text-ink-secondary hover:text-ink hover:border-brand/50 transition-colors"
                                        title={`[${catMeta.label}] ${tpl.content}`}
                                      >
                                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${catMeta.dot}`} />
                                        <span className="max-w-[220px] truncate">{tpl.name}</span>
                                      </button>
                                    );
                                  })}
                                  {quickPhrases
                                    .filter((p) => broadcastTemplates.length === 0 || !DEFAULT_QUICK_PHRASES_SET.has(p))
                                    .map((phrase, idx) => (
                                      <span
                                        key={`${idx}-${phrase}`}
                                        className="inline-flex items-center rounded-lg bg-subtle border border-line text-[11px] text-ink-secondary hover:border-brand/50"
                                      >
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setActiveChatText(phrase);
                                            setQuickPromptsOpen(false);
                                            composerRef.current?.focus();
                                          }}
                                          className="px-2.5 py-1 max-w-[220px] truncate hover:text-ink"
                                          title={phrase}
                                        >
                                          {phrase}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => saveQuickPhrases(quickPhrases.filter((p) => p !== phrase))}
                                          className="pr-2 pl-0.5 text-ink-muted hover:text-rose-500"
                                          title="删除短语"
                                        >
                                          ×
                                        </button>
                                      </span>
                                    ))}
                                </div>
                                {addingPhrase ? (
                                  <div className="flex items-center gap-1.5 pt-1 border-t border-line">
                                    <input
                                      value={newPhraseInput}
                                      onChange={(e) => setNewPhraseInput(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && newPhraseInput.trim()) {
                                          e.preventDefault();
                                          saveQuickPhrases([...quickPhrases, newPhraseInput.trim()]);
                                          setNewPhraseInput('');
                                          setAddingPhrase(false);
                                        } else if (e.key === 'Escape') {
                                          setAddingPhrase(false);
                                        }
                                      }}
                                      placeholder="输入新短语后按回车保存"
                                      className={`${INPUT_CLS} h-7 text-xs flex-1 px-2`}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (newPhraseInput.trim()) {
                                          saveQuickPhrases([...quickPhrases, newPhraseInput.trim()]);
                                          setNewPhraseInput('');
                                        }
                                        setAddingPhrase(false);
                                      }}
                                      className={`px-2.5 h-7 text-xs ${BTN_SECONDARY}`}
                                    >
                                      保存
                                    </button>
                                  </div>
                                ) : (
                                  <div className="pt-1 border-t border-line">
                                    <button
                                      type="button"
                                      onClick={() => setAddingPhrase(true)}
                                      className="text-[11px] text-ink-muted hover:text-ink inline-flex items-center gap-1"
                                    >
                                      <Plus className="w-3 h-3" /> 新增自定义短语
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}

                            <input
                              ref={chatFileRef}
                              type="file"
                              multiple
                              className="hidden"
                              onChange={(e) => void handleUploadChatFiles(e.target.files)}
                            />
                            <textarea
                              ref={composerRef}
                              rows={2}
                              value={chatText}
                              onChange={(e) => setActiveChatText(e.target.value)}
                              onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSendSingleChat();
                                } else if (e.key === 'Escape' && quickPromptsOpen) {
                                  setQuickPromptsOpen(false);
                                }
                              }}
                              placeholder={`给 ${activeNodeName} · #${activeTask.taskId} 主 Agent 发送消息（Ctrl + Enter）`}
                              className="w-full bg-transparent border-0 text-xs text-ink placeholder:text-ink-muted focus:outline-none resize-none min-h-[38px]"
                            />
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={uploadingChat}
                                  onClick={() => chatFileRef.current?.click()}
                                  className={`h-7 px-2.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                                  title="上传附件至当前任务"
                                >
                                  <Paperclip className={`w-3.5 h-3.5 ${uploadingChat ? 'animate-pulse' : ''}`} />
                                  <span>附件</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setQuickPromptsOpen((v) => !v)}
                                  className={`h-7 px-2.5 text-xs inline-flex items-center gap-1 ${
                                    quickPromptsOpen
                                      ? 'rounded-lg border border-brand bg-brand-soft text-brand-fg font-medium'
                                      : BTN_SECONDARY
                                  }`}
                                >
                                  <Sparkles className="w-3 h-3" />
                                  <span>快捷指令</span>
                                  <ChevronDown className={`w-3 h-3 transition-transform ${quickPromptsOpen ? 'rotate-180' : ''}`} />
                                </button>
                              </div>

                              <div className="flex items-center gap-2">
                                {chatRunning && (
                                  <button
                                    type="button"
                                    onClick={() => void handleStopChat()}
                                    title="中断当前回复"
                                    className="h-8 px-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
                                  >
                                    <Square className="w-3 h-3" /> 停止回复
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={!historyView || sendingChat || uploadingChat || (!chatText.trim() && chatAttachments.length === 0)}
                                  onClick={() => void handleSendSingleChat()}
                                  title="发送 (Ctrl + Enter)"
                                  className="h-8 w-8 rounded-full bg-primary text-primary-ink hover:opacity-90 disabled:opacity-35 inline-flex items-center justify-center transition-opacity shrink-0"
                                >
                                  <ArrowUp className="w-4 h-4" />
                                </button>
                              </div>
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-ink-muted">
                          <span>当前为只读视图（归档或子通道）</span>
                          <button
                            type="button"
                            onClick={() => {
                              setDataSource('auto');
                              setActiveSession({ kind: 'main', seg: currentMainSeg });
                            }}
                            className={`px-3 py-1.5 ${BTN_PRIMARY}`}
                          >
                            返回主 Agent 对话
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                <Modal open={taskViewTab !== 'chat'} onClose={() => setTaskViewTab('chat')} maxWidth="max-w-5xl"
                  title={taskViewTab === 'llm_config' ? '任务模型' : taskViewTab === 'llm_records' ? '模型调用记录' : '任务战果'}
                  subtitle={`${activeNodeName} · ${activeIndex?.task_name || activeTask.taskName || '未命名任务'}`}>
                {taskViewTab === 'llm_records' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={llmRecSessionFilter}
                          onChange={(e) => {
                            const val = e.target.value;
                            setLlmRecSessionFilter(val);
                            setLlmRecPage(0);
                          }}
                          className={`${SELECT_CLS} h-8 text-xs w-40`}
                        >
                          <option value="">全部 Agent 通道</option>
                          <option value="main">仅主 Agent (main)</option>
                          <option value="planner">仅 Planner</option>
                          <option value="work#">仅 Workers (work#)</option>
                        </select>
                        <input
                          value={llmRecModelFilter}
                          onChange={(e) => {
                            setLlmRecModelFilter(e.target.value);
                            setLlmRecPage(0);
                          }}
                          placeholder="按完整模型名过滤..."
                          className={`${INPUT_CLS} h-8 w-52 font-mono text-xs`}
                        />
                        <button
                          type="button"
                          onClick={() => void loadLlmRecords(activeTask.nodeId, activeTask.taskId)}
                          className={`px-3 h-8 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${llmRecLoading ? 'animate-spin' : ''}`} /> 查询
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="font-mono text-ink-muted">共 {llmRecordsTotal} 条（仅限 #{activeTask.taskId}）</span>
                        <button
                          type="button"
                          disabled={llmRecordsTotal === 0}
                          onClick={() => setClearLlmRecConfirmOpen(true)}
                          className={`px-2.5 h-8 inline-flex items-center gap-1 text-rose-500 ${BTN_SECONDARY}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" /> 清空本任务记录
                        </button>
                      </div>
                    </div>

                    {llmRecError ? (
                      <div className="p-4 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-500">
                        {llmRecError}
                      </div>
                    ) : llmRecLoading && llmRecords.length === 0 ? (
                      <div className="py-12 text-center text-ink-muted">正在加载任务 #{activeTask.taskId} 的 LLM 请求记录...</div>
                    ) : llmRecords.length === 0 ? (
                      <div className="py-12 text-center text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                        任务 #{activeTask.taskId} 暂无匹配的 LLM 调用记录。
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {llmRecords.map((rec) => {
                          const exp = expandedLlmRecords[rec.id];
                          return (
                            <div key={rec.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                              <button
                                type="button"
                                onClick={() => void toggleLlmRecordDetail(rec)}
                                className="w-full px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-subtle/50"
                              >
                                <div className="flex flex-wrap items-center gap-2 min-w-0">
                                  {exp?.open ? (
                                    <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                                  )}
                                  <span className="font-mono text-ink-muted">#{rec.id}</span>
                                  <span className="px-1.5 py-0.5 rounded bg-subtle border border-line font-mono text-ink">
                                    {rec.worker || rec.session_id || 'main'}
                                  </span>
                                  <span className="font-mono font-medium text-brand-fg">
                                    {rec.profile_name ? `${rec.profile_name} · ` : ''}
                                    {rec.model}
                                  </span>
                                  <StatusBadge
                                    status={rec.status === 'ok' || rec.status === 'success' ? 'success' : 'error'}
                                    label={rec.status || 'ok'}
                                  />
                                </div>
                                <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-ink-muted tabular-nums">
                                  <span>{rec.latency_ms}ms</span>
                                  <span>
                                    in {fmtTokens(rec.input_tokens)} / cache {fmtTokens(rec.cache_read)} / out{' '}
                                    {fmtTokens(rec.output_tokens)}
                                  </span>
                                  <span>{rec.ts ? new Date(rec.ts).toLocaleString() : ''}</span>
                                </div>
                              </button>

                              {exp?.open && (
                                <div className="border-t border-line p-3.5 space-y-3 bg-canvas/50">
                                  {exp.loading ? (
                                    <div className="text-ink-muted">正在加载请求/响应全文...</div>
                                  ) : exp.error ? (
                                    <div className="text-rose-500">{exp.error}</div>
                                  ) : exp.detail ? (
                                    <>
                                      {exp.detail.error && (
                                        <div className="p-2.5 rounded bg-rose-500/10 border border-rose-500/30 text-rose-500 font-mono">
                                          {exp.detail.error}
                                        </div>
                                      )}
                                      {[
                                        ['原始请求', exp.detail.raw_request],
                                        ['原始响应', exp.detail.raw_response],
                                        ['请求正文', exp.detail.request_body],
                                        ['响应正文', exp.detail.response_body],
                                      ].map(([label, body]) => body && (
                                        <div key={label}>
                                          <div className="flex items-center justify-between mb-1">
                                            <span className="font-semibold text-ink-secondary">{label}</span>
                                            <CopyButton text={body} label="复制" />
                                          </div>
                                          <pre className="bg-terminal border border-line rounded-lg p-3 text-[11px] font-mono text-emerald-300 max-h-64 overflow-y-auto whitespace-pre-wrap break-all">
                                            {prettyMaybeJson(body)}
                                          </pre>
                                        </div>
                                      ))}
                                      {!exp.detail.raw_request && !exp.detail.raw_response && !exp.detail.request_body && !exp.detail.response_body && (
                                        <div className="text-ink-muted">该条记录未留存请求/响应正文。</div>
                                      )}
                                    </>
                                  ) : null}
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {llmRecordsTotal > 30 && (
                          <div className="flex items-center justify-between pt-2">
                            <span className="text-ink-muted">
                              第 {llmRecPage + 1} / {Math.ceil(llmRecordsTotal / 30)} 页
                            </span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={llmRecPage <= 0}
                                onClick={() => {
                                  const next = Math.max(0, llmRecPage - 1);
                                  setLlmRecPage(next);
                                }}
                                className={`px-3 py-1 ${BTN_SECONDARY}`}
                              >
                                上一页
                              </button>
                              <button
                                type="button"
                                disabled={(llmRecPage + 1) * 30 >= llmRecordsTotal}
                                onClick={() => {
                                  const next = llmRecPage + 1;
                                  setLlmRecPage(next);
                                }}
                                className={`px-3 py-1 ${BTN_SECONDARY}`}
                              >
                                下一页
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {taskViewTab === 'llm_config' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-sm text-ink">
                        任务 #{activeTask.taskId} 专属模型链与 Token 统计（仅作用于当前任务）
                      </span>
                      <button
                        type="button"
                        onClick={() => void loadTaskLlm(activeTask.nodeId, activeTask.taskId)}
                        className={`px-3 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${taskLlmLoading ? 'animate-spin' : ''}`} /> 刷新状态
                      </button>
                    </div>

                    {taskLlmError ? (
                      <div className="p-4 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-500">
                        {taskLlmError}
                      </div>
                    ) : !taskLlm ? (
                      <div className="py-10 text-center text-ink-muted">正在加载任务 LLM 配置...</div>
                    ) : (
                      <>
                        {/* Current Status Card */}
                        <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-ink-muted">当前生效：</span>
                              <span className="font-mono font-semibold text-brand-fg">{activeModelSummary}</span>
                              {taskLlm.llm_failover_state && (
                                <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-300 font-mono">
                                  Failover: {taskLlm.llm_failover_state}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              disabled={savingTaskLlm || editProfileIds.length === 0}
                              onClick={() => void handleSaveTaskLlm({ resetDefault: true })}
                              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                            >
                              <RotateCcw className="w-3 h-3" /> 恢复节点默认池
                            </button>
                          </div>
                          {taskLlm.llm_failover_reason && (
                            <div className="text-amber-600 dark:text-amber-400 font-mono text-[11px]">
                              {taskLlm.llm_failover_reason}
                            </div>
                          )}

                          {/* Node-Local Profile Picker */}
                          <div className="space-y-2 pt-2 border-t border-line">
                            <div className="font-medium text-ink-secondary">
                              方式 A：直接从该节点已有的 LLM Profile 热切换（按点击顺序组成主/备链）：
                            </div>
                            {taskLlm.available_profiles.length === 0 ? (
                              <div className="text-ink-muted">该节点暂未配置远程 LLM Profile，请使用下方总控模板下发。</div>
                            ) : (
                              <div className="flex flex-wrap gap-2">
                                {taskLlm.available_profiles.map((p) => {
                                  const idx = editProfileIds.indexOf(p.id);
                                  const active = idx >= 0;
                                  const isCurrentActive = editActiveProfileId === p.id;
                                  return (
                                    <div key={p.id} className="inline-flex items-center rounded-lg border border-line bg-subtle/50 overflow-hidden">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditProfileIds((prev) => {
                                            const next = prev.includes(p.id)
                                              ? prev.filter((id) => id !== p.id)
                                              : [...prev, p.id];
                                            if (editActiveProfileId === p.id && !next.includes(p.id)) {
                                              setEditActiveProfileId(next[0] || 0);
                                            }
                                            return next;
                                          });
                                        }}
                                        className={`px-2.5 py-1.5 font-mono transition-colors ${
                                          active ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:text-ink'
                                        }`}
                                      >
                                        {active && <span className="mr-1 opacity-80">#{idx + 1}</span>}
                                        {p.name} ({p.model})
                                      </button>
                                      {active && (
                                        <button
                                          type="button"
                                          onClick={() => setEditActiveProfileId(p.id)}
                                          className={`px-2 py-1.5 border-l border-line text-[11px] ${
                                            isCurrentActive
                                              ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300 font-semibold'
                                              : 'text-ink-muted hover:text-ink'
                                          }`}
                                          title="设为主生效模型"
                                        >
                                          {isCurrentActive ? '★ 主用' : '设为主用'}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                              <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={editRotate}
                                  onChange={(e) => setEditRotate(e.target.checked)}
                                />
                                允许该任务在主模型报错/限流时自动 Failover 轮转备选链
                              </label>
                              <button
                                type="button"
                                disabled={savingTaskLlm}
                                onClick={() => void handleSaveTaskLlm()}
                                className={`px-4 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {savingTaskLlm ? '应用中...' : `保存并热切换任务 #${activeTask.taskId}`}
                              </button>
                            </div>
                          </div>

                          {/* Optional Fleet Template Direct Push & Bind */}
                          {llmTemplates.length > 0 && (
                            <div className="space-y-2 pt-3 border-t border-line">
                              <div className="font-medium text-ink-secondary">
                                方式 B：从总控模型库勾选套模板并自动同步+绑定到本任务（节点缺啥自动补啥）：
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {llmTemplates.map((lt) => {
                                  const idx = selectedFleetTplIds.indexOf(lt.id);
                                  const active = idx >= 0;
                                  return (
                                    <button
                                      key={lt.id}
                                      type="button"
                                      onClick={() =>
                                        setSelectedFleetTplIds((prev) =>
                                          prev.includes(lt.id) ? prev.filter((id) => id !== lt.id) : [...prev, lt.id],
                                        )
                                      }
                                      className={`px-2.5 py-1 rounded-lg border transition-colors ${
                                        active
                                          ? 'bg-brand text-white border-brand'
                                          : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                                      }`}
                                    >
                                      {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                                      {lt.name} ({lt.model})
                                    </button>
                                  );
                                })}
                              </div>
                              {selectedFleetTplIds.length > 0 && (
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    disabled={savingTaskLlm}
                                    onClick={() => void handleSaveTaskLlm({ useFleetTemplates: true })}
                                    className={`px-4 py-1.5 inline-flex items-center gap-1.5 ${BTN_ACCENT}`}
                                  >
                                    同步并应用到任务 #{activeTask.taskId} ({selectedFleetTplIds.length})
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Per-Task By-Model Token Ledger */}
                        <div className="bg-surface border border-line rounded-xl overflow-hidden">
                          <div className="px-4 py-2.5 border-b border-line bg-subtle/50 font-semibold text-ink">
                            任务 #{activeTask.taskId} 按模型独立消耗统计
                          </div>
                          {taskLlm.by_model.length === 0 ? (
                            <div className="p-6 text-center text-ink-muted">本任务暂无按模型计量数据。</div>
                          ) : (
                            <table className="w-full text-left border-collapse">
                              <thead className="bg-subtle text-ink-muted border-b border-line">
                                <tr>
                                  <th className="p-2.5">Model</th>
                                  <th className="p-2.5">调用次数</th>
                                  <th className="p-2.5">Input</th>
                                  <th className="p-2.5">Cache Read</th>
                                  <th className="p-2.5">Cache Write</th>
                                  <th className="p-2.5">Output</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line font-mono tabular-nums">
                                {taskLlm.by_model.map((m) => (
                                  <tr key={m.model}>
                                    <td className="p-2.5 font-medium text-ink">{m.model}</td>
                                    <td className="p-2.5">{m.calls}</td>
                                    <td className="p-2.5">{m.input_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.cache_read_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.cache_write_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.output_tokens.toLocaleString()}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {taskViewTab === 'task_intel' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-ink">
                        任务 #{activeTask.taskId} 独立战果与提取凭据（不含同节点其他任务）
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={withTokenQuery(
                            `/api/sessions/credentials/export?node_id=${encodeURIComponent(activeTask.nodeId)}&task_id=${encodeURIComponent(activeTask.taskId)}&format=csv`,
                          )}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <Download className="w-3.5 h-3.5" /> 导出本任务凭据 CSV
                        </a>
                        <button
                          type="button"
                          onClick={() => void loadTaskIntel(activeTask.nodeId, activeTask.taskId)}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${taskIntelLoading ? 'animate-spin' : ''}`} /> 刷新
                        </button>
                      </div>
                    </div>

                    {taskIntelLoading && !taskIntel ? (
                      <div className="py-12 text-center text-ink-muted">正在加载本任务聚合情报...</div>
                    ) : (
                      <>
                        {taskIntel && taskIntel.credentials.length > 0 && (
                          <div className="bg-surface border border-line rounded-xl overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-line bg-subtle/50 flex items-center justify-between">
                              <span className="font-semibold text-ink">
                                本任务凭据与 Key ({taskIntel.credentials.length})
                              </span>
                              <button
                                type="button"
                                onClick={() => setRevealSecrets((v) => !v)}
                                className="text-brand-fg hover:underline inline-flex items-center gap-1"
                              >
                                {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                                {revealSecrets ? '脱敏' : '显示明文'}
                              </button>
                            </div>
                            <table className="w-full text-left border-collapse">
                              <thead className="bg-subtle text-ink-muted border-b border-line">
                                <tr>
                                  <th className="p-2.5">类型</th>
                                  <th className="p-2.5">域名 / 用户</th>
                                  <th className="p-2.5">Secret / Key</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line font-mono">
                                {taskIntel.credentials.map((c) => (
                                  <tr key={c.id}>
                                    <td className="p-2.5 text-ink">{c.label}</td>
                                    <td className="p-2.5 text-ink-secondary">
                                      {c.domain || '-'} / {c.username || '-'}
                                    </td>
                                    <td className="p-2.5 flex items-center gap-2">
                                      <span>{revealSecrets ? c.secret : maskSecretValue(c.secret)}</span>
                                      {c.secret && <CopyButton text={c.secret} label="复制" />}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {taskIntel && taskIntel.highlights.length > 0 ? (
                          <div className="space-y-3">
                            {taskIntel.highlights.map((hl) => (
                              <div key={hl.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                                <div className="px-4 py-2 border-b border-line bg-subtle/50 flex items-center justify-between">
                                  <span className="font-semibold text-ink">{hl.title}</span>
                                  <CopyButton text={hl.content} label="复制 MD" />
                                </div>
                                <div className="p-4">
                                  <MarkdownContent content={hl.content} />
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          (!taskIntel || taskIntel.credentials.length === 0) && (
                            <div className="py-12 text-center text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                              本任务暂无已提取战果或凭据（可点击右上角「收集全集群会话」更新索引）。
                            </div>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}
                </Modal>
              </>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Global Important Highlights Aggregation */}
      {tab === 'highlights' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
              <input type="checkbox" checked={onlyTables} onChange={(e) => setOnlyTables(e.target.checked)} />
              仅显示包含结构化 Markdown 表格的汇总成果
            </label>
            <span className="text-ink-muted">当前展示 {filteredHighlights.length} 条主 Agent 汇总成果</span>
          </div>

          {filteredHighlights.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-16 px-6 text-center space-y-2 text-xs text-ink-muted">
              <div className="text-sm font-medium text-ink">暂无已聚合战果数据</div>
              <div>可点击右上角「收集全集群会话」同步各节点数据。</div>
            </div>
          ) : (
            <div className="space-y-4">
              {filteredHighlights.map((hl) => (
                <div key={hl.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-line bg-subtle/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg font-semibold">
                        {hl.node_name}
                      </span>
                      <span className="font-mono text-ink-muted">#{hl.task_id}</span>
                      <span className="font-semibold text-ink truncate max-w-md">{hl.task_name}</span>
                      {hl.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] text-ink-secondary"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-ink-muted">{hl.ts ? new Date(hl.ts).toLocaleString() : ''}</span>
                      <CopyButton text={hl.content} label="复制 MD" />
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTask({ nodeId: hl.node_id, taskId: hl.task_id, taskName: hl.task_name });
                          setTaskViewTab('chat');
                          setTab('chat');
                        }}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5" /> 打开会话
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpNativeTaskPanel(hl.node_id, hl.task_id)}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> 进入子面板
                      </button>
                    </div>
                  </div>
                  <div className="p-5">
                    <MarkdownContent content={hl.content} />
                  </div>
                </div>
              ))}
            </div>
          )}

          {intel && intel.milestones.length > 0 && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
              <div className="text-xs font-semibold text-ink">
                各节点播报板关键探索节点 ({intel.milestones.length})
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                {intel.milestones.slice(0, 18).map((m, idx) => (
                  <div key={idx} className="bg-subtle/60 border border-line rounded-lg p-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-brand-fg font-medium truncate">
                        {m.node_name} · #{m.task_id}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] text-ink-muted">
                        {String(m.kind || 'node')}
                      </span>
                    </div>
                    <div className="font-medium text-ink line-clamp-1">{String(m.title || m.summary || '-')}</div>
                    {Boolean(m.detail || m.value) && (
                      <div className="text-[11px] font-mono text-ink-muted truncate">
                        {String(m.value || m.detail)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Grouped Plaintext Credential Pool (2-Row Apple Minimal Toolbar) */}
      {tab === 'credentials' && (
        <div className="space-y-3 text-xs">
          {/* Compact 2-Row Filter & Action Bar */}
          <div className="bg-surface border border-line rounded-xl p-3 space-y-2.5">
            {/* Row 1: Vault + Read State | Core Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setCredVaultMode('active');
                      setCredProviderFilter('all');
                      setCredTierFilter('all');
                      setSelectedCredIds({});
                    }}
                    className={`px-3 py-1 rounded-md font-medium transition-colors tabular-nums ${
                      credVaultMode === 'active'
                        ? 'bg-surface text-ink shadow-2xs'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    当前 ({apiActiveCredsCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCredVaultMode('archived');
                      setCredProviderFilter('all');
                      setCredTierFilter('all');
                      setSelectedCredIds({});
                    }}
                    className={`px-3 py-1 rounded-md font-medium transition-colors tabular-nums ${
                      credVaultMode === 'archived'
                        ? 'bg-surface text-ink shadow-2xs'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    已归档 ({apiArchivedVisibleCount})
                  </button>
                </div>

                {credVaultMode === 'active' && (
                  <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 text-[11px]">
                    {(
                      [
                        { key: 'unread', label: '未读', cnt: readStatusCounts.unread },
                        { key: 'all', label: '全部', cnt: readStatusCounts.all },
                        { key: 'read', label: '已读', cnt: readStatusCounts.read },
                      ] as const
                    ).map((opt) => {
                      const active = credReadFilter === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => updateCredReadFilter(opt.key)}
                          className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                            active
                              ? 'bg-surface text-ink shadow-2xs'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          {opt.label} ({opt.cnt})
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {credVaultMode === 'archived' ? (
                  <button
                    type="button"
                    disabled={
                      Boolean(aiClassifyStatus?.running) ||
                      triggeringAiClassify ||
                      archivedRecoverableCount === 0
                    }
                    onClick={() =>
                      void handleRunAiClassify({
                        force: true,
                        mode: 'all',
                        scope: 'archived',
                        archivedFilter: 'recoverable',
                      })
                    }
                    className={`px-3 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_ACCENT}`}
                    title="复测归档库中非失效凭据"
                  >
                    {aiClassifyStatus?.running || triggeringAiClassify ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Zap className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {aiClassifyStatus?.running
                        ? `复测中 (${aiClassifyStatus.processed}/${aiClassifyStatus.total})…`
                        : `复测非失效 (${archivedRecoverableCount})`}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(aiClassifyStatus?.running) || triggeringAiClassify || (intel?.credentials.length || 0) === 0}
                    onClick={() =>
                      void handleRunAiClassify({
                        force: (aiClassifyStatus?.pending_unclassified || 0) === 0,
                        mode: 'all',
                        scope: 'active',
                      })
                    }
                    className={`px-3 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_ACCENT}`}
                    title={
                      aiClassifyStatus?.zero_cost_only
                        ? '对当前凭据执行零消费探活'
                        : '对当前凭据执行实测验活'
                    }
                  >
                    {aiClassifyStatus?.running || triggeringAiClassify ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Zap className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {aiClassifyStatus?.running
                        ? `验活中 (${aiClassifyStatus.processed}/${aiClassifyStatus.total})…`
                        : (aiClassifyStatus?.pending_unclassified || 0) > 0
                          ? `实测新凭据 (${aiClassifyStatus?.pending_unclassified})`
                          : '实测验活'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setCredLookupModalOpen(true);
                    window.setTimeout(() => credLookupInputRef.current?.focus(), 80);
                  }}
                  className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>查重 / 补录</span>
                </button>

                {/* Filter Popover */}
                <details
                  className="relative"
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                  }}
                >
                  <summary
                    className={`cursor-pointer list-none px-2.5 py-1.5 inline-flex items-center gap-1.5 rounded-lg relative ${BTN_SECONDARY}`}
                    title="显示范围与过滤条件"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    <span>筛选</span>
                    {(onlySupplyProviders || !hideNonAiMisc || !hideMockCredentials || !hideInvalidCredentials || hideOpenAiBonusRisk || credSelectMode) && (
                      <span className="w-1.5 h-1.5 rounded-full bg-brand" />
                    )}
                  </summary>
                  <div className="absolute z-30 right-0 mt-1.5 w-60 rounded-xl border border-line bg-surface shadow-xl p-2 text-xs text-ink space-y-1">
                    <label
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none"
                      title="仅显示 AWS / Anthropic / OpenAI / Azure / Gemini / Vertex / OpenRouter 共 8 个供货主力厂商，临时隐藏 DeepSeek / Zhipu / Moonshot / 其他官方 AI 与可用中转"
                    >
                      <span>仅看供货 8 厂</span>
                      <div className="flex items-center gap-1.5">
                        {hiddenNonSupplyCount > 0 && (
                          <span className="text-[10px] font-mono text-ink-muted">{hiddenNonSupplyCount}</span>
                        )}
                        <input
                          type="checkbox"
                          checked={onlySupplyProviders}
                          onChange={(e) => updateOnlySupplyProviders(e.target.checked)}
                        />
                      </div>
                    </label>
                    <label
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none"
                      title="折叠非 LLM 站点账号/平台令牌、免费或未验明上游的免密网关、以及无配对 URL 的孤儿 sk-；保留全部官方 AI、有 URL 中转及已实测付费网关"
                    >
                      <span>隐藏杂项与弱网关</span>
                      <div className="flex items-center gap-1.5">
                        {hiddenNonAiMiscCount > 0 && (
                          <span className="text-[10px] font-mono text-ink-muted">{hiddenNonAiMiscCount}</span>
                        )}
                        <input
                          type="checkbox"
                          checked={hideNonAiMisc}
                          onChange={(e) => updateHideNonAiMisc(e.target.checked)}
                        />
                      </div>
                    </label>
                    <label className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none">
                      <span>过滤测试假 Key</span>
                      <div className="flex items-center gap-1.5">
                        {hiddenMockCredCount > 0 && (
                          <span className="text-[10px] font-mono text-ink-muted">{hiddenMockCredCount}</span>
                        )}
                        <input
                          type="checkbox"
                          checked={hideMockCredentials}
                          onChange={(e) => updateHideMockCredentials(e.target.checked)}
                        />
                      </div>
                    </label>
                    <label className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none">
                      <span>隐藏已失效</span>
                      <div className="flex items-center gap-1.5">
                        {hiddenInvalidCredCount > 0 && (
                          <span className="text-[10px] font-mono text-ink-muted">{hiddenInvalidCredCount}</span>
                        )}
                        <input
                          type="checkbox"
                          checked={hideInvalidCredentials}
                          onChange={(e) => updateHideInvalidCredentials(e.target.checked)}
                        />
                      </div>
                    </label>
                    <label
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none"
                      title={OPENAI_CREDITS_BONUS_NOTICE}
                    >
                      <span>过滤赠金高危</span>
                      <div className="flex items-center gap-1.5">
                        {hiddenOpenAiBonusRiskCount > 0 && (
                          <span className="text-[10px] font-mono text-ink-muted">{hiddenOpenAiBonusRiskCount}</span>
                        )}
                        <input
                          type="checkbox"
                          checked={hideOpenAiBonusRisk}
                          onChange={(e) => updateHideOpenAiBonusRisk(e.target.checked)}
                        />
                      </div>
                    </label>
                    <div className="my-1 border-t border-line" />
                    <label className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-subtle cursor-pointer select-none">
                      <span>多选模式</span>
                      <input
                        type="checkbox"
                        checked={credSelectMode}
                        onChange={(e) => setCredSelectMode(e.target.checked)}
                      />
                    </label>
                  </div>
                </details>

                {/* Overflow Menu: Probe Settings + Bulk Archive / Purge / Export */}
                <details
                  className="relative"
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                  }}
                >
                  <summary
                    aria-label="更多凭据操作"
                    className={`cursor-pointer list-none h-8 w-8 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
                    title="验活设置、批量归档与导出"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                  </summary>
                  <div
                    className="absolute z-30 right-0 mt-1.5 w-52 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                    onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                  >
                    <button
                      type="button"
                      onClick={() => setCredProbeModalOpen(true)}
                      className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                    >
                      <Sliders className="w-3.5 h-3.5 text-ink-muted" /> 验活设置与轮转池
                    </button>

                    <div className="my-1 border-t border-line" />

                    {credVaultMode === 'active' ? (
                      <>
                        <button
                          type="button"
                          disabled={markingHarvested || queryFilteredCredentials.every((c) => !c.is_harvested)}
                          onClick={() => void handleResetHarvested()}
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <RotateCcw className="w-3.5 h-3.5 text-ink-muted" /> 重置已读状态
                        </button>
                        <button
                          type="button"
                          disabled={dismissingCredentials || !visibleCredentials.some((c) => c.is_harvested)}
                          onClick={() => {
                            const readItems = visibleCredentials.filter((c) => c.is_harvested);
                            void handleDismissCredentials(readItems, '当前视图已读凭据');
                          }}
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Archive className="w-3.5 h-3.5 text-ink-muted" /> 归档已读
                          </span>
                          <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                            {visibleCredentials.filter((c) => c.is_harvested).length}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={dismissingCredentials || visibleCredentials.length === 0}
                          onClick={() => void handleDismissCredentials(visibleCredentials, '当前视图全部凭据')}
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Archive className="w-3.5 h-3.5 text-ink-muted" /> 归档当前全部
                          </span>
                          <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                            {visibleCredentials.length}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={dismissingCredentials || visibleCredentials.length === 0}
                          onClick={() =>
                            void handleDismissCredentials(visibleCredentials, '当前视图全部凭据', { purgeOnly: true })
                          }
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Trash2 className="w-3.5 h-3.5" /> 清理当前并防重
                          </span>
                          <span className="font-mono text-[11px] tabular-nums">{visibleCredentials.length}</span>
                        </button>
                        <div className="my-1 border-t border-line" />
                        <a
                          href={withTokenQuery(
                            `/api/sessions/credentials/export?format=csv${hideInvalidCredentials ? '&exclude_invalid=1' : ''}${hideOpenAiBonusRisk ? '&exclude_openai_bonus_risk=1' : ''}${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`,
                          )}
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                        >
                          <Download className="w-3.5 h-3.5 text-ink-muted" /> 导出 CSV
                        </a>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={
                            Boolean(aiClassifyStatus?.running) ||
                            triggeringAiClassify ||
                            archivedNodeScoped.length === 0
                          }
                          onClick={() =>
                            void handleRunAiClassify({
                              force: true,
                              mode: 'all',
                              scope: 'archived',
                              archivedFilter: 'all',
                            })
                          }
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Zap className="w-3.5 h-3.5 text-brand-fg" /> 复测归档全量
                          </span>
                          <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                            {archivedNodeScoped.length}
                          </span>
                        </button>
                        {archivedRevivablePaid.length > 0 && (
                          <button
                            type="button"
                            disabled={dismissingCredentials}
                            onClick={() =>
                              void handleRestoreDismissed(archivedRevivablePaid, '归档库中复测付费可用的凭据')
                            }
                            className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-left disabled:opacity-40"
                          >
                            <span className="inline-flex items-center gap-2">
                              <RotateCcw className="w-3.5 h-3.5" /> 移回付费可用
                            </span>
                            <span className="font-mono text-[11px] tabular-nums">{archivedRevivablePaid.length}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={dismissingCredentials || apiArchivedCreds.length === 0}
                          onClick={() => void handleRestoreDismissed(apiArchivedCreds, '历史归档凭据')}
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <RotateCcw className="w-3.5 h-3.5 text-ink-muted" /> 全部移回活跃
                          </span>
                          <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                            {apiArchivedCreds.length}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={dismissingCredentials || visibleCredentials.length === 0}
                          onClick={() =>
                            void handleDismissCredentials(visibleCredentials, '当前归档视图凭据', { purgeOnly: true })
                          }
                          className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Trash2 className="w-3.5 h-3.5" /> 清除当前明文
                          </span>
                          <span className="font-mono text-[11px] tabular-nums">{visibleCredentials.length}</span>
                        </button>
                        <div className="my-1 border-t border-line" />
                        <a
                          href={withTokenQuery(
                            `/api/sessions/credentials/archived/export?format=csv${hideInvalidCredentials ? '&exclude_invalid=1' : ''}${hideOpenAiBonusRisk ? '&exclude_openai_bonus_risk=1' : ''}${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`,
                          )}
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                        >
                          <Download className="w-3.5 h-3.5 text-ink-muted" /> 导出归档 CSV
                        </a>
                      </>
                    )}
                  </div>
                </details>
              </div>
            </div>

            {/* Row 2: Fixed Tier Filter Row (Never shifts or wraps unpredictably) + Node Select & Search */}
            <div className="pt-2 border-t border-line/70 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'all', label: '全部分级', cnt: credTierCounts.all, dot: '' },
                    { id: 'paid', label: '付费可用', cnt: credTierCounts.paid, dot: 'bg-emerald-500' },
                    { id: 'low_tier', label: '仅低阶可用', cnt: credTierCounts.low_tier, dot: 'bg-cyan-500' },
                    { id: 'free', label: '免费受限', cnt: credTierCounts.free, dot: 'bg-amber-500' },
                    { id: 'unverified', label: '待核验', cnt: credTierCounts.unverified, dot: 'bg-zinc-400' },
                    { id: 'invalid', label: '已失效', cnt: credTierCounts.invalid, dot: 'bg-rose-500' },
                  ] as const
                ).map((t) => {
                  const active = credTierFilter === t.id;
                  const empty = t.id !== 'all' && t.cnt === 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        const nextTier = active && t.id !== 'all' ? 'all' : t.id;
                        setCredTierFilter(nextTier);
                        setCredProviderFilter('all');
                      }}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors inline-flex items-center gap-1.5 tabular-nums whitespace-nowrap ${
                        active
                          ? 'bg-primary text-primary-ink border-primary shadow-2xs'
                          : empty
                            ? 'bg-subtle/30 border-transparent text-ink-muted/55 hover:text-ink-muted'
                            : 'bg-subtle/70 border-line/70 text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {t.dot && <span className={`w-1.5 h-1.5 rounded-full ${t.dot}`} />}
                      <span>{t.label}</span>
                      <span className="font-mono text-[10.5px] opacity-85">{t.cnt}</span>
                    </button>
                  );
                })}
                {hideNonAiMisc && nonAiMiscItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setNonAiMiscDrawerOpen((v) => !v)}
                    className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors inline-flex items-center gap-1.5 tabular-nums whitespace-nowrap ${
                      nonAiMiscDrawerOpen
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40'
                        : 'bg-subtle/70 border-line/70 text-ink-muted hover:text-ink'
                    }`}
                    title="非 LLM 站点账号/平台令牌、免费/未验明上游的免密网关、以及无 URL 孤儿 sk- 已折叠隔离，点此展开查看或一键清理"
                  >
                    {nonAiMiscDrawerOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                    <span>杂项与弱网关</span>
                    <span className="font-mono text-[10.5px] opacity-85">{nonAiMiscItems.length}</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0 w-full sm:w-auto">
                {credMachinePills.items.length > 0 && (
                  <select
                    aria-label="按节点筛选凭据"
                    value={nodeFilter}
                    onChange={(e) => setNodeFilter(e.target.value)}
                    className={`${SELECT_CLS} h-8 text-xs max-w-[155px]`}
                  >
                    <option value="">全部节点 ({credMachinePills.totalCount})</option>
                    {credMachinePills.items.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.count})
                      </option>
                    ))}
                  </select>
                )}
                <div className="relative flex-1 sm:w-52">
                  <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="搜索 Key、模型或任务..."
                    className={`${INPUT_CLS} pl-8 pr-7 h-8 text-xs`}
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => setSearch('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Row 3: Dedicated Provider Row (Separated cleanly from Tier Row) */}
            <div className="pt-2 border-t border-line/70 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCredProviderFilter('all')}
                className={`px-2.5 py-1 rounded-lg border font-medium transition-colors tabular-nums ${
                  credProviderFilter === 'all'
                    ? 'bg-primary text-primary-ink border-primary'
                    : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                }`}
              >
                全部 ({providerCounts.all || 0})
              </button>
              {PROVIDER_ORDER.map((p) => {
                const isCore = CORE_SUPPLY_GROUP_SET.has(p as SupplyProviderKey);
                const alwaysVisible = ALWAYS_VISIBLE_PROVIDER_TAB_SET.has(p as SupplyProviderKey);
                if (onlySupplyProviders && !isCore && credProviderFilter !== p) return null;
                const cnt = providerCounts[p] || 0;
                if (cnt === 0 && !alwaysVisible && credProviderFilter !== p) return null;
                const active = credProviderFilter === p;
                const meta = SUPPLY_PROVIDER_META[p as SupplyProviderKey];
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setCredProviderFilter(active ? 'all' : p)}
                    title={meta ? `${meta.label} · ${meta.pasteHint}` : p}
                    className={`px-2.5 py-1 rounded-lg border font-medium transition-colors tabular-nums ${
                      active
                        ? 'bg-primary text-primary-ink border-primary'
                        : cnt === 0
                          ? 'bg-subtle/35 border-line/60 text-ink-muted/60 hover:text-ink-secondary'
                          : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {meta?.tabLabel || p} ({cnt})
                  </button>
                );
              })}
            </div>
          </div>

          {hideNonAiMisc && nonAiMiscDrawerOpen && nonAiMiscItems.length > 0 && (
            <div className="bg-surface border border-amber-500/30 rounded-xl p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-medium text-ink flex items-center gap-2">
                    <span>杂项与弱网关折叠区 ({nonAiMiscItems.length})</span>
                    <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted font-normal">
                      已隔离出主凭据池
                    </span>
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    包含非 LLM 站点账号/平台令牌、免费或未验明上游模型的免密网关、以及无配对 URL 的孤儿 sk-（彻底清理仅保留去重哈希，不占历史归档区）
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={dismissingCredentials}
                    onClick={() =>
                      void handleDismissCredentials(nonAiMiscItems, '杂项与弱网关凭据', { purgeOnly: true })
                    }
                    className="px-2.5 py-1 rounded-lg border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400 text-[11px] font-medium inline-flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>一键彻底清理 ({nonAiMiscItems.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setNonAiMiscDrawerOpen(false)}
                    className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                  >
                    收起
                  </button>
                </div>
              </div>
              <div className="divide-y divide-line border border-line rounded-lg overflow-hidden">
                {nonAiMiscGroups.map((grp) => {
                  const isOpen = Boolean(expandedMiscGroups[grp.key]);
                  return (
                    <div key={grp.key} className="bg-subtle/25">
                      <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedMiscGroups((prev) => ({ ...prev, [grp.key]: !prev[grp.key] }))
                            }
                            className="inline-flex items-center gap-1.5 font-medium text-ink hover:text-brand-fg truncate"
                          >
                            {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                            <span className="truncate">{grp.label}</span>
                            <span className="font-mono text-[11px] text-ink-muted tabular-nums">({grp.items.length})</span>
                          </button>
                          <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] font-mono text-ink-muted">
                            {grp.items[0]?.kind || 'misc'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedMiscGroups((prev) => ({ ...prev, [grp.key]: !prev[grp.key] }))
                            }
                            className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-subtle text-[11px] text-ink-secondary"
                          >
                            {isOpen ? '收起详情' : '展开查看'}
                          </button>
                          <button
                            type="button"
                            disabled={dismissingCredentials}
                            onClick={() =>
                              void handleDismissCredentials(grp.items, `${grp.label} 杂项凭据`, { purgeOnly: true })
                            }
                            className="px-2 py-0.5 rounded border border-line bg-surface hover:border-rose-500/40 text-ink-secondary hover:text-rose-500 text-[11px] inline-flex items-center gap-1 disabled:opacity-40"
                          >
                            <Trash2 className="w-3 h-3" /> 彻底清理
                          </button>
                        </div>
                      </div>
                      {isOpen && (
                        <div className="px-3 pb-2.5 pt-1 space-y-1.5 border-t border-line/60 bg-surface/60">
                          {grp.items.map((c) => (
                            <div
                              key={c.id}
                              className="flex flex-wrap items-center justify-between gap-2 text-[11px] py-1 border-b border-line/40 last:border-b-0"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="font-mono text-ink truncate">
                                  {formatCredentialLine(c)}
                                </div>
                                <div className="text-[10.5px] text-ink-muted truncate">
                                  {[c.domain, c.ai_tag?.summary || c.note].filter(Boolean).join(' · ') || c.kind}
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => void copySingleCredentialField(c.secret, '杂项凭据', { itemForMarkRead: c })}
                                  className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary text-[10.5px]"
                                >
                                  复制
                                </button>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={() =>
                                    void handleDismissCredentials([c], c.label || c.kind, { purgeOnly: true })
                                  }
                                  className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:border-rose-500/40 text-ink-muted hover:text-rose-500 text-[10.5px]"
                                  title="彻底清理（保留防重哈希）"
                                >
                                  清理
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Main Credential Display Area */}
          {groupedCredentials.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-ink-muted space-y-2">
              <div>
                {(credVaultMode === 'active' ? loadingIntel && !intel : loadingArchivedCreds && archivedCredentials.length === 0)
                  ? '正在加载凭据库数据...'
                  : credVaultMode === 'archived'
                    ? archivedCredentials.length === 0
                      ? '暂无归档记录。'
                      : '无匹配归档凭据。'
                    : credReadFilter === 'read' && readStatusCounts.all > 0
                      ? '暂无已读记录。'
                      : credReadFilter === 'unread' && readStatusCounts.all > 0
                        ? `${readStatusCounts.all} 条记录已全部已读。`
                        : '暂无记录，点击右上角「同步」拉取。'}
              </div>
              {!loadingIntel && credReadFilter !== 'all' && readStatusCounts.all > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => updateCredReadFilter('all')}
                    className={`px-3 py-1 ${BTN_SECONDARY}`}
                  >
                    切换到「全部 ({readStatusCounts.all})」查看
                  </button>
                </div>
              )}
            </div>
          ) : !credSelectMode ? (
            <div className="bg-surface border border-line rounded-xl">
              {/* Clean Sticky Copy Bar */}
              <div className="sticky top-0 z-20 bg-surface/95 backdrop-blur border-b border-line rounded-t-xl">
                <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-medium text-ink tabular-nums">
                      共 {visibleCredentials.length} 条凭据
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" /> 未读
                      <span className="ml-1">✓ 已读</span>
                      <span className="hidden sm:inline ml-1">· 可直接划选复制</span>
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 text-[11px]"
                      title="纯格式：仅复制 Key 或表单批量行；含备注：附带分组头与实测说明"
                    >
                      <button
                        type="button"
                        onClick={() => updateCredCopyMode('supply')}
                        className={`px-2.5 py-0.5 rounded-md font-medium transition-colors ${
                          credCopyMode === 'supply'
                            ? 'bg-surface text-ink shadow-2xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        纯格式
                      </button>
                      <button
                        type="button"
                        onClick={() => updateCredCopyMode('audit')}
                        className={`px-2.5 py-0.5 rounded-md font-medium transition-colors ${
                          credCopyMode === 'audit'
                            ? 'bg-surface text-ink shadow-2xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        含备注
                      </button>
                    </div>

                    {credCopyMode === 'audit' && (
                      <>
                        <label className="inline-flex items-center gap-1 text-[11px] text-ink-secondary cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={credCopyWithHeaders}
                            onChange={(e) => updateCredCopyWithHeaders(e.target.checked)}
                          />
                          <span>分组头</span>
                        </label>
                        <label className="inline-flex items-center gap-1 text-[11px] text-ink-secondary cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={credCopyWithMeta}
                            onChange={(e) => updateCredCopyWithMeta(e.target.checked)}
                          />
                          <span>分级备注</span>
                        </label>
                      </>
                    )}

                    <label
                      className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer select-none"
                      title="复制后自动将对应条目设为已读"
                    >
                      <input
                        type="checkbox"
                        checked={autoMarkReadOnCopy}
                        onChange={(e) => updateAutoMarkReadOnCopy(e.target.checked)}
                      />
                      <span>复制即标已读</span>
                    </label>

                    {lastAutoMarked && (
                      <button
                        type="button"
                        disabled={markingHarvested}
                        onClick={() => {
                          const undoSecrets = lastAutoMarked.secrets;
                          setLastAutoMarked(null);
                          void setCredentialsHarvestState(
                            undoSecrets,
                            false,
                            `已撤销 ${undoSecrets.length} 条已读标记`,
                          );
                        }}
                        className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <RotateCcw className="w-3 h-3" /> 撤销 ({lastAutoMarked.secrets.length})
                      </button>
                    )}

                    {credTierFilter === 'low_tier' && (() => {
                      const lowTierGoogleItems = visibleCredentials.filter(
                        (c) => getEffectiveCredTier(c) === 'low_tier' && isGoogleLowTierCandidate(c),
                      );
                      if (lowTierGoogleItems.length === 0) return null;
                      const busyDeep = probingGroupKey === '__low_tier_google_deep__';
                      return (
                        <button
                          type="button"
                          disabled={busyDeep}
                          onClick={() =>
                            void handleProbeCredentialsSubset(
                              lowTierGoogleItems,
                              '低阶 Google 深测 3.8/4H/4N',
                              { groupKey: '__low_tier_google_deep__', deepAudit: true },
                            )
                          }
                          title="强制深测当前可见低阶 Google 凭据：复查 gemini-4-neon 能否复活回付费，并实测区分可跑 3.8-flash / 4-hydrogen"
                          className="px-2.5 py-1 text-[11px] font-medium rounded-lg border border-violet-500/40 bg-violet-500/15 hover:bg-violet-500/25 text-violet-700 dark:text-violet-300 inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          {busyDeep ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Sparkles className="w-3 h-3" />
                          )}
                          <span>
                            {busyDeep ? '深测中…' : `一键深测 3.8/4H/4N (${lowTierGoogleItems.length})`}
                          </span>
                        </button>
                      );
                    })()}

                    <button
                      type="button"
                      disabled={visibleCredentials.length === 0}
                      onClick={() =>
                        void copyCredentialsBatch(
                          visibleCredentials,
                          `当前全部 (${visibleCredentials.length} 条)`,
                          { mode: credCopyMode, strictSupply: credCopyMode === 'supply' },
                        )
                      }
                      className={`px-3 py-1 text-[11px] font-medium inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                    >
                      <Copy className="w-3 h-3" /> 复制全部 ({visibleCredentials.length})
                    </button>
                  </div>
                </div>
              </div>

              {/* Drag-Selectable Pure Text Stream with Non-Selectable Visual Read Markers */}
              <div
                ref={plaintextBoxRef}
                onCopy={handlePlaintextNativeCopy}
                className="p-4 text-xs leading-6 overflow-x-auto rounded-b-xl"
              >
                {groupedCredentials.map(({ group, items }, groupIdx) => {
                  const meta = SUPPLY_PROVIDER_META[group];
                  const isAzureGroup = group === 'azure_oai' || group === 'azure_claude';
                  const compliantAzureItems = isAzureGroup
                    ? items.filter((c) => parseAzureCredential(c).urlStatus === 'ok')
                    : [];
                  const legacyAzureItems = isAzureGroup
                    ? items.filter((c) => parseAzureCredential(c).urlStatus === 'legacy_openai_only')
                    : [];
                  const legacyAzureCount = legacyAzureItems.length;
                  const visibleItems = isAzureGroup
                    ? azureDomainFilter === 'compliant'
                      ? compliantAzureItems
                      : azureDomainFilter === 'legacy'
                        ? legacyAzureItems
                        : items
                    : items;
                  const unreadInGroup = visibleItems.filter((c) => !c.is_harvested).length;
                  const paidItems = visibleItems.filter((c) => getEffectiveCredTier(c) === 'paid');
                  const lowTierInGroup = visibleItems.filter((c) => getEffectiveCredTier(c) === 'low_tier');
                  const verified38PlusInGroup = visibleItems.filter((c) =>
                    /可跑(?:3\.8-flash|4H)/.test(c.ai_tag?.summary || ''),
                  );
                  const keylessGatewayCount =
                    group === 'sk'
                      ? visibleItems.filter((c) => c.kind === 'llm_gateway' || /^gateway\|/i.test(c.secret)).length
                      : 0;
                  const awsStats =
                    group === 'aws'
                      ? {
                          absk: items.filter((c) => parseAwsCredential(c).subtype === 'absk'),
                          akia: items.filter((c) => parseAwsCredential(c).subtype === 'akia'),
                        }
                      : null;
                  const vertexStats =
                    group === 'vertex'
                      ? (() => {
                          const saJson = items.filter((c) => {
                            const vx = parseVertexCredential(c);
                            return vx.subtype === 'adc_json' && vx.valid;
                          });
                          const apiKeys = items.filter((c) => {
                            const vx = parseVertexCredential(c);
                            return vx.subtype === 'api_key' && vx.valid;
                          });
                          const dedupInfo = deduplicateVertexSaCredentials(saJson);
                          return {
                            saJson,
                            apiKeys,
                            dedupedSaJson: dedupInfo.deduped,
                            projectCounts: dedupInfo.projectCounts,
                            duplicateProjectCount: dedupInfo.duplicateCount,
                          };
                        })()
                      : null;
                  const isGroupCollapsed = Boolean(collapsedCredGroups[group]);
                  return (
                    <div
                      key={group}
                      id={`cred-group-${group}`}
                      className={`${groupIdx > 0 ? 'mt-5' : ''} scroll-mt-24 rounded-lg`}
                    >
                      <div
                        className="select-none leading-6 flex flex-wrap items-center justify-between gap-2 py-1 border-b border-line/60 mb-1"
                        style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                      >
                        <div className="inline-flex flex-wrap items-center gap-1.5">
                          <span
                            role="button"
                            tabIndex={-1}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              setCollapsedCredGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                            }
                            title={isGroupCollapsed ? `展开 ${meta.label} 分组` : `折叠收起 ${meta.label} 分组`}
                            className="inline-flex items-center justify-center w-4 cursor-pointer text-ink-muted hover:text-ink"
                          >
                            {isGroupCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <span className="font-semibold text-ink">{meta.label}</span>
                          <span className="px-1.5 py-0.5 rounded bg-subtle border border-line/70 text-[10px] font-sans text-ink-secondary">
                            {meta.pasteHint}
                          </span>
                          <span
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              setCollapsedCredGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                            }
                            className="text-[11px] font-sans text-ink-muted cursor-pointer hover:text-ink tabular-nums"
                          >
                            ({visibleItems.length} 条{isAzureGroup && azureDomainFilter !== 'all' ? ` / 共 ${items.length}` : ''} · 未读 {unreadInGroup}
                            {group === 'aws' && awsStats
                              ? ` · ABSK ${awsStats.absk.length}${awsStats.akia.length > 0 ? ` · AKIA+SK ${awsStats.akia.length}` : ''}`
                              : ''}
                            {group === 'azure_oai' && legacyAzureCount > 0 ? ` · 旧openai域名 ${legacyAzureCount}` : ''}
                            {group === 'sk' && keylessGatewayCount > 0 ? ` · 免密网关 ${keylessGatewayCount}` : ''}
                            {isGroupCollapsed ? ' · 已折叠' : ''})
                          </span>
                          {isAzureGroup && (legacyAzureCount > 0 || compliantAzureItems.length > 0) && (
                            <span className="inline-flex items-center rounded border border-line bg-subtle p-0.5 text-[10px] font-sans">
                              <button
                                type="button"
                                onClick={() => updateAzureDomainFilter('all')}
                                className={`px-1.5 py-0.5 rounded transition-colors ${
                                  azureDomainFilter === 'all'
                                    ? 'bg-surface text-ink font-semibold shadow-2xs'
                                    : 'text-ink-muted hover:text-ink'
                                }`}
                              >
                                全部 ({items.length})
                              </button>
                              <button
                                type="button"
                                onClick={() => updateAzureDomainFilter('compliant')}
                                title="仅显示 cognitiveservices.azure.com / services.ai.azure.com 合规可交货域名"
                                className={`px-1.5 py-0.5 rounded transition-colors ${
                                  azureDomainFilter === 'compliant'
                                    ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-semibold'
                                    : 'text-ink-muted hover:text-ink'
                                }`}
                              >
                                合规域名 ({compliantAzureItems.length})
                              </button>
                              <button
                                type="button"
                                onClick={() => updateAzureDomainFilter('legacy')}
                                title="仅显示旧 *.openai.azure.com 域名"
                                className={`px-1.5 py-0.5 rounded transition-colors ${
                                  azureDomainFilter === 'legacy'
                                    ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold'
                                    : 'text-ink-muted hover:text-ink'
                                }`}
                              >
                                旧域名 ({legacyAzureCount})
                              </button>
                            </span>
                          )}
                        </div>

                        <div className="inline-flex flex-wrap items-center gap-1.5 text-[11px] font-sans">
                          {meta.isPureSingleKey ? (
                            <>
                              {credTierFilter === 'all' && paidItems.length > 0 ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyCredentialsBatch(
                                        paidItems,
                                        `${meta.label} 付费纯 Key (${paidItems.length} 条)`,
                                        { mode: 'supply', strictSupply: true },
                                      )
                                    }
                                    title="仅复制本组已实测付费/可用的纯 Key（一行一个，自动过滤已失效/待核验与备注）"
                                    className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1"
                                  >
                                    <Copy className="w-2.5 h-2.5" /> 复制付费纯 Key ({paidItems.length})
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyCredentialsBatch(
                                        items,
                                        `${meta.label} 本组 (${items.length} 条)`,
                                        { mode: credCopyMode, strictSupply: credCopyMode === 'supply' },
                                      )
                                    }
                                    className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                                  >
                                    <Copy className="w-2.5 h-2.5" /> 复制本组 ({items.length})
                                  </button>
                                </>
                              ) : (
                                <>
                                  {group === 'gemini' &&
                                    credTierFilter === 'low_tier' &&
                                    verified38PlusInGroup.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void copyCredentialsBatch(
                                            verified38PlusInGroup,
                                            `Google AI Studio 可跑 3.8/4H 纯 Key (${verified38PlusInGroup.length} 条)`,
                                            { mode: 'supply', strictSupply: true },
                                          )
                                        }
                                        title="仅复制本组已深测可跑 gemini-3.8-flash / gemini-4-hydrogen 的纯 Key（一行一个）"
                                        className="px-2 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-700 dark:text-cyan-300 font-medium inline-flex items-center gap-1"
                                      >
                                        <Copy className="w-2.5 h-2.5" /> 复制可跑 3.8/4H ({verified38PlusInGroup.length})
                                      </button>
                                    )}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyCredentialsBatch(
                                        items,
                                        `${meta.label} (${items.length} 条)`,
                                        { mode: credCopyMode, strictSupply: credCopyMode === 'supply' },
                                      )
                                    }
                                    className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1"
                                  >
                                    <Copy className="w-2.5 h-2.5" />{' '}
                                    {credCopyMode === 'supply' ? `复制纯 Key (${items.length})` : `复制本组 (${items.length})`}
                                  </button>
                                </>
                              )}
                            </>
                          ) : group === 'azure_oai' || group === 'azure_claude' ? (
                            <>
                              <button
                                type="button"
                                disabled={
                                  azureDomainFilter === 'legacy'
                                    ? visibleItems.length === 0
                                    : compliantAzureItems.length === 0 && credCopyMode === 'supply'
                                }
                                onClick={() =>
                                  void copyCredentialsBatch(
                                    azureDomainFilter === 'legacy'
                                      ? visibleItems
                                      : credCopyMode === 'supply'
                                        ? compliantAzureItems
                                        : visibleItems,
                                    azureDomainFilter === 'legacy'
                                      ? `${meta.label} 旧域名 (${visibleItems.length} 条)`
                                      : `${meta.label} 合规批量 (${(credCopyMode === 'supply' ? compliantAzureItems : visibleItems).length} 条)`,
                                    {
                                      mode: credCopyMode,
                                      strictSupply: azureDomainFilter !== 'legacy' && credCopyMode === 'supply',
                                    },
                                  )
                                }
                                title={
                                  azureDomainFilter === 'legacy'
                                    ? '复制当前筛选出的旧 openai.azure.com 凭据（供自建中转站使用）'
                                    : '按表单「批量填写（一行一个账号）」格式复制：API Key URL [TPM RPM]，自动过滤旧 openai.azure.com 域名'
                                }
                                className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1 disabled:opacity-40"
                              >
                                <Copy className="w-2.5 h-2.5" />{' '}
                                {azureDomainFilter === 'legacy'
                                  ? `复制旧域名 (${visibleItems.length})`
                                  : credCopyMode === 'supply'
                                    ? `复制合规批量 (${compliantAzureItems.length})`
                                    : `复制本组 (${visibleItems.length})`}
                              </button>
                            </>
                          ) : group === 'aws' && awsStats ? (
                            <>
                              {awsStats.absk.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyCredentialsBatch(
                                      awsStats.absk,
                                      `${meta.label} ABSK (${awsStats.absk.length} 条)`,
                                      { mode: 'supply', strictSupply: true },
                                    )
                                  }
                                  title="仅复制本组纯 ABSK Key（不含 Region 后缀），可直接贴入表单 API Key 框"
                                  className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1"
                                >
                                  <Copy className="w-2.5 h-2.5" /> 复制纯 ABSK ({awsStats.absk.length})
                                </button>
                              )}
                              {awsStats.akia.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyCredentialsBatch(
                                      awsStats.akia,
                                      `${meta.label} AKIA+SK (${awsStats.akia.length} 条)`,
                                      { mode: 'supply', strictSupply: false },
                                    )
                                  }
                                  title="复制本组实测可调 Bedrock 的 AKIA|SecretKey|Region 列表（单条也可用行内 复制 AK / 复制 SK 分栏贴入表单）"
                                  className="px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-300 font-medium inline-flex items-center gap-1"
                                >
                                  <Copy className="w-2.5 h-2.5" /> 复制 AKIA+SK ({awsStats.akia.length})
                                </button>
                              )}
                              {credCopyMode === 'audit' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyCredentialsBatch(items, `${meta.label} (${items.length} 条)`, { mode: 'audit' })
                                  }
                                  className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                                >
                                  <Copy className="w-2.5 h-2.5" /> 复制对账文本 ({items.length})
                                </button>
                              )}
                            </>
                          ) : group === 'vertex' && vertexStats ? (
                            <>
                              {vertexStats.saJson.length > 0 && vertexStats.duplicateProjectCount > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void downloadVertexJsonBatch(vertexStats.dedupedSaJson, {
                                      batchLabel: '按项目去重',
                                    })
                                  }
                                  title={`当前 ${vertexStats.saJson.length} 份 JSON 共属 ${vertexStats.dedupedSaJson.length} 个独立 GCP 项目，按项目去重并优先保留 付费 / 4-neon / Claude / 高配额 的最优 1 份`}
                                  className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1"
                                >
                                  <Download className="w-2.5 h-2.5" /> 按项目去重下载 ({vertexStats.dedupedSaJson.length} 项目)
                                </button>
                              )}
                              {vertexStats.saJson.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => void downloadVertexJsonBatch(vertexStats.saJson)}
                                  title="按表单「上传多个 JSON 文件（一个文件一个账号）」要求批量导出 .json 文件"
                                  className={
                                    vertexStats.duplicateProjectCount > 0
                                      ? 'px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1'
                                      : 'px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1'
                                  }
                                >
                                  <Download className="w-2.5 h-2.5" /> 批量下载 JSON ({vertexStats.saJson.length} 个)
                                </button>
                              )}
                              {vertexStats.apiKeys.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyCredentialsBatch(
                                      vertexStats.apiKeys,
                                      `Vertex Express Key (${vertexStats.apiKeys.length} 条)`,
                                      { mode: 'supply', strictSupply: true },
                                    )
                                  }
                                  className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                                >
                                  <Copy className="w-2.5 h-2.5" /> 复制 Vertex Key ({vertexStats.apiKeys.length})
                                </button>
                              )}
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                void copyCredentialsBatch(items, `${meta.label} (${items.length} 条)`, {
                                  mode: credCopyMode,
                                  strictSupply: false,
                                })
                              }
                              className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                            >
                              <Copy className="w-2.5 h-2.5" /> 复制本组 ({items.length})
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={probingGroupKey === group || visibleItems.length === 0}
                            onClick={() =>
                              void handleProbeCredentialsSubset(visibleItems, `${meta.label} 本组`, { groupKey: group })
                            }
                            title={
                              aiClassifyStatus?.zero_cost_only
                                ? `强制实时零消费重测本组当前可见的 ${visibleItems.length} 条凭据`
                                : `强制实时深度验活本组当前可见的 ${visibleItems.length} 条凭据（遵循上方「仅零消费探活」开关）`
                            }
                            className="px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 font-medium inline-flex items-center gap-1 disabled:opacity-40"
                          >
                            {probingGroupKey === group ? (
                              <Loader2 className="w-2.5 h-2.5 animate-spin" />
                            ) : (
                              <Zap className="w-2.5 h-2.5" />
                            )}
                            <span>
                              {probingGroupKey === group ? '验活中…' : `验活本组 (${visibleItems.length})`}
                            </span>
                          </button>
                          {group === 'gemini' && lowTierInGroup.length > 0 && (
                            <button
                              type="button"
                              disabled={
                                probingGroupKey === group ||
                                probingGroupKey === `${group}:deep` ||
                                probingGroupKey === '__low_tier_google_deep__'
                              }
                              onClick={() =>
                                void handleProbeCredentialsSubset(
                                  lowTierInGroup,
                                  'Google AI Studio 低阶深测 3.8/4H/4N',
                                  { groupKey: `${group}:deep`, deepAudit: true },
                                )
                              }
                              title="强制深测本组低阶 Key：复查 gemini-4-neon 能否复活回付费，并实测区分可跑 3.8-flash / 4-hydrogen"
                              className="px-2 py-0.5 rounded border border-violet-500/40 bg-violet-500/10 hover:bg-violet-500/20 text-violet-700 dark:text-violet-300 font-medium inline-flex items-center gap-1 disabled:opacity-40"
                            >
                              {probingGroupKey === `${group}:deep` ? (
                                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              ) : (
                                <Sparkles className="w-2.5 h-2.5" />
                              )}
                              <span>
                                {probingGroupKey === `${group}:deep`
                                  ? '深测中…'
                                  : `深测 3.8/4H/4N (${lowTierInGroup.length})`}
                              </span>
                            </button>
                          )}
                          {credVaultMode === 'active' && unreadInGroup > 0 && (
                            <button
                              type="button"
                              disabled={markingHarvested}
                              onClick={() =>
                                void setCredentialsHarvestState(
                                  visibleItems.filter((x) => !x.is_harvested).map((x) => x.secret),
                                  true,
                                  `已将 ${group} 组的 ${unreadInGroup} 条未读项标为已读`,
                                )
                              }
                              className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink"
                            >
                              本组标已读
                            </button>
                          )}
                          {credVaultMode === 'active' ? (
                            <>
                              <button
                                type="button"
                                disabled={dismissingCredentials || visibleItems.length === 0}
                                onClick={() =>
                                  void handleDismissCredentials(visibleItems, `${group} 组凭据`)
                                }
                                title="将当前显示凭据移入历史归档库（加密保存快照，且防回流）"
                                className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-brand-fg inline-flex items-center gap-1 disabled:opacity-40"
                              >
                                <Archive className="w-2.5 h-2.5" /> 归档本组 ({visibleItems.length})
                              </button>
                              <button
                                type="button"
                                disabled={dismissingCredentials || visibleItems.length === 0}
                                onClick={() =>
                                  void handleDismissCredentials(visibleItems, `${group} 组凭据`, { purgeOnly: true })
                                }
                                title="彻底清理当前显示凭据并仅留 SHA-256 防回流哈希（不进历史归档库，适合清理已失效废 Key）"
                                className="px-2 py-0.5 rounded border border-line bg-subtle hover:border-rose-500/40 text-ink-secondary hover:text-rose-500 inline-flex items-center gap-1 disabled:opacity-40"
                              >
                                <Trash2 className="w-2.5 h-2.5" /> 清理本组
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={dismissingCredentials || visibleItems.length === 0}
                                onClick={() =>
                                  void handleRestoreDismissed(visibleItems, `${group} 组归档凭据`)
                                }
                                title="将当前显示归档凭据移回当前活跃池"
                                className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-brand-fg inline-flex items-center gap-1 disabled:opacity-40"
                              >
                                <RotateCcw className="w-2.5 h-2.5" /> 本组移回活跃池
                              </button>
                              <button
                                type="button"
                                disabled={dismissingCredentials || visibleItems.length === 0}
                                onClick={() =>
                                  void handleDismissCredentials(visibleItems, `${group} 组归档凭据`, { purgeOnly: true })
                                }
                                title="彻底抹除当前显示归档明文，仅留 SHA-256 防回流哈希"
                                className="px-2 py-0.5 rounded border border-line bg-subtle hover:border-rose-500/40 text-ink-secondary hover:text-rose-500 inline-flex items-center gap-1 disabled:opacity-40"
                              >
                                <Trash2 className="w-2.5 h-2.5" /> 本组抹除明文
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {!isGroupCollapsed && group === 'oai' && !hideOpenAiBonusRisk && hiddenOpenAiBonusRiskCount > 0 && (
                        <div
                          onMouseDown={(e) => e.preventDefault()}
                          className="select-none mb-1.5 px-2.5 py-1 rounded-lg border border-amber-500/30 bg-amber-500/10 text-[11px] font-sans text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2"
                          style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                        >
                          <span>检测到 {hiddenOpenAiBonusRiskCount} 条疑似赠金福利账号</span>
                          <button
                            type="button"
                            onClick={() => updateHideOpenAiBonusRisk(true)}
                            className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-medium shrink-0"
                          >
                            一键过滤
                          </button>
                        </div>
                      )}

                      {!isGroupCollapsed && visibleItems.length === 0 && (
                        <div className="px-2 py-1 text-[11px] font-sans text-ink-muted">
                          当前域名筛选下暂无条目（可切换上方「全部」查看）。
                        </div>
                      )}

                      {!isGroupCollapsed &&
                        visibleItems.map((c) => {
                          const azureInfo =
                            group === 'azure_oai' || group === 'azure_claude' ? parseAzureCredential(c) : null;
                          const awsInfo = group === 'aws' ? parseAwsCredential(c) : null;
                          const vertexInfo = group === 'vertex' ? parseVertexCredential(c) : null;
                          const rateLabel = formatCompactRateLimit(
                            c.ai_tag?.rate_limit_tpm,
                            c.ai_tag?.rate_limit_rpm,
                          );
                          const tierAdvice = estimateProviderTierAdvice(
                            group,
                            c.ai_tag?.rate_limit_tpm,
                            c.ai_tag?.rate_limit_rpm,
                          );
                          const oaiCreditsRisk = group === 'oai' ? assessOpenAiCreditsRisk(c) : null;
                          const googleScaleBadge =
                            group === 'gemini' || group === 'vertex'
                              ? (() => {
                                  const s = c.ai_tag?.summary || '';
                                  const hasNeon = (c.ai_tag?.models_sample || []).some((m) =>
                                    /gemini-4-neon/i.test(m),
                                  );
                                  if (c.ai_tag?.tier === 'paid' && (hasNeon || /大额|支持4-neon/i.test(s))) {
                                    return {
                                      level: 'big' as const,
                                      badge: '大额 · 4-neon',
                                      hint: '实测可调用 gemini-4-neon',
                                    };
                                  }
                                  if (/4-neon限流/.test(s)) {
                                    return {
                                      level: 'rate_limited' as const,
                                      badge: '4-neon 限流',
                                      hint: '常规模型可用，gemini-4-neon 遇到 429 限流',
                                    };
                                  }
                                  if (hasNeon || /大额候选|含4-neon/i.test(s)) {
                                    return {
                                      level: 'big_candidate' as const,
                                      badge: '含 4-neon',
                                      hint: '模型列表含 gemini-4-neon，建议深度验活确认',
                                    };
                                  }
                                  if (/可跑3\.8-flash\+4H/.test(s)) {
                                    return {
                                      level: 'low_38' as const,
                                      badge: '可跑 3.8+4H',
                                      hint: '无 4-neon，但实测支持 gemini-3.8-flash 与 gemini-4-hydrogen',
                                    };
                                  }
                                  if (/可跑3\.8-flash/.test(s)) {
                                    return {
                                      level: 'low_38' as const,
                                      badge: '可跑 3.8-flash',
                                      hint: '无 4-neon，但实测支持 gemini-3.8-flash',
                                    };
                                  }
                                  if (/可跑4H/.test(s)) {
                                    return {
                                      level: 'low_38' as const,
                                      badge: '可跑 4H',
                                      hint: '无 4-neon，但实测支持 gemini-4-hydrogen',
                                    };
                                  }
                                  if (/无4-neon\/3\.8-flash\/4H/.test(s)) {
                                    return {
                                      level: 'small' as const,
                                      badge: '仅 3.5-lite',
                                      hint: '无 4-neon/3.8-flash/4H，仅低阶保活模型可用',
                                    };
                                  }
                                  if (/小额|无4-neon/i.test(s)) {
                                    return {
                                      level: 'small' as const,
                                      badge: '常规',
                                      hint: '不支持 gemini-4-neon',
                                    };
                                  }
                                  return null;
                                })()
                              : null;
                          const vertexRegionBadge =
                            group === 'vertex'
                              ? (() => {
                                  const s = c.ai_tag?.summary || '';
                                  const billM = /账单([A-Z]{3})/.exec(s);
                                  const refM = /参考([A-Z]{2,4})/.exec(s);
                                  const dateM = /(20\d{2}-\d{2})/.exec(s);
                                  const dateSuffix = dateM?.[1] ? ` · ${dateM[1]}` : '';
                                  if (billM?.[1]) {
                                    return {
                                      kind: 'billing' as const,
                                      badge: `账单 ${billM[1]}${dateSuffix}`,
                                      hint: '通过 GCP Cloud Billing API 实测结算币种',
                                    };
                                  }
                                  if (refM?.[1]) {
                                    return {
                                      kind: 'resource' as const,
                                      badge: `参考 ${refM[1]}${dateSuffix}`,
                                      hint: '由资源部署地推断，仅供参考',
                                    };
                                  }
                                  if (dateM?.[1]) {
                                    return {
                                      kind: 'age' as const,
                                      badge: `${dateM[1]} 建项`,
                                      hint: '项目创建年月',
                                    };
                                  }
                                  return null;
                                })()
                              : null;
                          const modelsList = c.ai_tag?.models_sample || [];
                          const vertexClaudeBadge =
                            group === 'vertex' &&
                            (modelsList.some((m) => /claude/i.test(m)) || /支持Claude/i.test(c.ai_tag?.summary || ''))
                              ? {
                                  badge: '支持 Claude',
                                  hint: '实测可调用 Vertex AI Anthropic Claude 模型',
                                }
                              : null;
                          const vertexStatusWarnBadge =
                            group === 'vertex'
                              ? (() => {
                                  const s = c.ai_tag?.summary || '';
                                  if (/未绑结算/.test(s)) {
                                    return {
                                      tone: 'rose' as const,
                                      badge: '未绑结算',
                                      hint: '该项目未绑定有效结算账户',
                                    };
                                  }
                                  if (/账单已关闭/.test(s)) {
                                    return {
                                      tone: 'rose' as const,
                                      badge: '账单已关闭',
                                      hint: '关联结算账号已关闭或欠费',
                                    };
                                  }
                                  if (/无预测权限/.test(s)) {
                                    return {
                                      tone: 'amber' as const,
                                      badge: '无推理权限',
                                      hint: '缺少推理权限（403）',
                                    };
                                  }
                                  if (/配额耗尽/.test(s)) {
                                    return {
                                      tone: 'amber' as const,
                                      badge: '配额耗尽 429',
                                      hint: '项目配额返回 429',
                                    };
                                  }
                                  if (/疑似试用/.test(s)) {
                                    return {
                                      tone: 'amber' as const,
                                      badge: '疑似试用账单',
                                      hint: '账单名称含试用字样',
                                    };
                                  }
                                  return null;
                                })()
                              : null;
                          const modelsSummary =
                            modelsList.length > 0
                              ? `${modelsList.slice(0, 3).join(', ')}${modelsList.length > 3 ? ` +${modelsList.length - 3}` : ''}`
                              : '';

                          return (
                        <div
                          key={c.id}
                          data-cred-id={c.id}
                          className={`group px-1 -mx-1 rounded leading-6 hover:bg-subtle/60 transition-all duration-300 ${
                            highlightedCredId === c.id
                              ? 'ring-2 ring-brand bg-brand-soft/35 py-0.5'
                              : ''
                          }`}
                        >
                          {/* Non-selectable per-row status toggle */}
                          <span
                            role="button"
                            tabIndex={-1}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              void setCredentialsHarvestState(
                                [c.secret],
                                !c.is_harvested,
                                !c.is_harvested ? '已设为已读' : '已恢复为未读',
                              )
                            }
                            title={
                              c.is_harvested
                                ? '已读（点击恢复为未读）'
                                : '未读（点击设为已读）'
                            }
                            className="select-none inline-flex items-center justify-center w-4 mr-1.5 cursor-pointer align-middle"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {c.is_harvested ? (
                              <span className="text-[11px] text-ink-muted font-sans">✓</span>
                            ) : (
                              <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" />
                            )}
                          </span>

                          {/* ONLY this pure credential text participates in mouse drag selection */}
                          <span
                            data-cred-text="1"
                            className={`select-text font-mono break-all ${
                              c.ai_tag?.tier === 'invalid'
                                ? 'text-ink-muted line-through opacity-50'
                                : c.is_harvested
                                  ? 'text-ink-muted opacity-50'
                                  : 'text-ink'
                            }`}
                          >
                            {formatCredentialLine(c)}
                          </span>

                          {/* Non-selectable companion badges: read badge, tier, TPM/RPM, models, & per-field supply pills */}
                          <span
                            onMouseDown={(e) => e.preventDefault()}
                            className="select-none ml-1.5 inline-flex flex-wrap items-center gap-1 align-middle font-sans"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {c.is_harvested && (
                              <span className="px-1.5 py-0.5 rounded bg-subtle text-[10px] text-ink-muted/80">
                                已读
                              </span>
                            )}
                            {c.rotation_entry && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                  c.rotation_entry.status === 'active'
                                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                    : c.rotation_entry.status === 'disabled'
                                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
                                      : 'bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                }`}
                                title={[
                                  `分组: ${c.rotation_entry.new_api_group}`,
                                  `虚拟别名: ${c.rotation_entry.alias_model} → ${c.rotation_entry.upstream_model}`,
                                  `状态: ${c.rotation_entry.status}`,
                                  c.rotation_entry.last_error,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              >
                                ⚡ 轮转 · {c.rotation_entry.alias_model} #{c.rotation_entry.new_api_channel_id}
                                {c.rotation_entry.status !== 'active' ? ` (${c.rotation_entry.status})` : ''}
                              </span>
                            )}
                            {group === 'sk' && (c.kind === 'llm_gateway' || /^gateway\|/i.test(c.secret)) && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-teal-500/15 border border-teal-500/35 text-[10px] font-medium text-teal-700 dark:text-teal-300"
                                title="已实测可用的免密网关（归入中转/网关区，含已验明付费或低阶模型）"
                              >
                                免密网关
                              </span>
                            )}
                            {c.ai_tag && (
                              <>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                    c.ai_tag.model_used === 'probe:bypass_stealth'
                                      ? 'bg-indigo-500/15 border-indigo-500/30 text-indigo-700 dark:text-indigo-300'
                                      : c.ai_tag.tier === 'paid'
                                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                        : c.ai_tag.tier === 'low_tier'
                                          ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-700 dark:text-cyan-300'
                                          : c.ai_tag.tier === 'free'
                                            ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
                                            : c.ai_tag.tier === 'invalid'
                                              ? 'bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                              : 'bg-subtle border-line text-ink-muted'
                                  }`}
                                  title={
                                    [
                                      c.ai_tag.model_used === 'probe:bypass_stealth'
                                        ? '来源：免自动探活直通（仅本地静态校验，零外联留一手；可点单条/分组「验活」手动强测）'
                                        : c.ai_tag.model_used === 'rule:static'
                                          ? '来源：本地静态校验（零外联）'
                                          : c.ai_tag.model_used?.startsWith('probe:deep')
                                            ? '来源：主动实测探针（深度验余额）'
                                            : c.ai_tag.model_used?.startsWith('probe:zero_cost')
                                              ? '来源：主动实测探针（仅零消费）'
                                              : c.ai_tag.model_used === 'rule'
                                                ? '来源：规则硬拦截'
                                                : c.ai_tag.model_used
                                                  ? `来源：AI语义归类 (${c.ai_tag.model_used})`
                                                  : '',
                                      c.ai_tag.summary || '',
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')
                                  }
                                >
                                  {c.ai_tag.model_used === 'probe:bypass_stealth'
                                    ? '免探直通'
                                    : c.ai_tag.tier === 'paid'
                                      ? '付费'
                                      : c.ai_tag.tier === 'low_tier'
                                        ? '仅低阶'
                                        : c.ai_tag.tier === 'free'
                                          ? '免费受限'
                                          : c.ai_tag.tier === 'invalid'
                                            ? '已失效'
                                            : c.ai_tag.tier === 'mock'
                                              ? '假 Key'
                                              : '待核验'}
                                  {c.ai_tag.sub_provider &&
                                  (group === 'sk' ||
                                    group === 'other_ai' ||
                                    group === 'other' ||
                                    c.ai_tag.sub_provider !== (SUPPLY_PROVIDER_META[group]?.label || ''))
                                    ? ` · ${c.ai_tag.sub_provider}`
                                    : ''}
                                </span>

                                {rateLabel && (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-[10px] font-medium text-sky-700 dark:text-sky-300 tabular-nums"
                                    title={
                                      group === 'vertex'
                                        ? `GCP Service Usage 实测项目配额上限：RPM ${c.ai_tag.rate_limit_rpm ?? '-'}`
                                        : `实测响应头限流：TPM ${c.ai_tag.rate_limit_tpm ?? '-'} / RPM ${c.ai_tag.rate_limit_rpm ?? '-'}`
                                    }
                                  >
                                    {rateLabel}
                                  </span>
                                )}

                                {tierAdvice && (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-[10px] font-medium text-violet-700 dark:text-violet-300"
                                    title={tierAdvice.flagshipHint}
                                  >
                                    {tierAdvice.tierBadge}
                                  </span>
                                )}

                                {modelsSummary && (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-subtle border border-line/80 text-[10px] font-mono text-ink-secondary max-w-[230px] truncate"
                                    title={
                                      azureInfo?.urlStatus === 'legacy_openai_only'
                                        ? `实际已部署模型 (${modelsList.length}，部署名→底层模型)：${modelsList.join(', ')}`
                                        : `可用模型样本 (${modelsList.length})：${modelsList.join(', ')}`
                                    }
                                  >
                                    {modelsSummary}
                                  </span>
                                )}

                                {c.ai_tag.summary &&
                                  (c.ai_tag.tier !== 'unverified' || c.ai_tag.model_used?.startsWith('probe:')) && (
                                    <span className="text-[10px] text-ink-muted max-w-[280px] truncate" title={c.ai_tag.summary}>
                                      {c.ai_tag.summary}
                                    </span>
                                  )}

                                {c.ai_tag.base_url &&
                                  group !== 'azure_oai' &&
                                  group !== 'azure_claude' &&
                                  group !== 'xai' &&
                                  group !== 'oai' &&
                                  group !== 'ant' &&
                                  group !== 'gemini' &&
                                  group !== 'or' &&
                                  !c.secret.startsWith(`${c.ai_tag.base_url}|`) &&
                                  !c.secret.startsWith(`gateway|${c.ai_tag.base_url}|`) &&
                                  !c.secret.startsWith(`relay|${c.ai_tag.base_url}|`) && (
                                    <button
                                      type="button"
                                      onClick={() => void copySingleCredentialField(c.ai_tag!.base_url, '接口地址')}
                                      title={`点击复制配对接口地址：${c.ai_tag.base_url}`}
                                      className="px-1.5 py-0.5 rounded bg-brand-soft/40 border border-brand/30 text-[10px] font-mono text-brand-fg hover:bg-brand-soft/70"
                                    >
                                      {c.ai_tag.base_url}
                                    </button>
                                  )}
                              </>
                            )}

                            {oaiCreditsRisk && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                  oaiCreditsRisk.level === 'confirmed_bonus'
                                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-700 dark:text-rose-300'
                                    : oaiCreditsRisk.level === 'confirmed_paid'
                                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-700 dark:text-emerald-300'
                                      : oaiCreditsRisk.level === 'high_risk'
                                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-200'
                                        : oaiCreditsRisk.level === 'low_risk'
                                          ? 'bg-teal-500/15 border-teal-500/30 text-teal-700 dark:text-teal-300'
                                          : 'bg-subtle border-line text-ink-secondary'
                                }`}
                                title={oaiCreditsRisk.detailHint}
                              >
                                {oaiCreditsRisk.badge}
                              </span>
                            )}

                            {googleScaleBadge && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                                  googleScaleBadge.level === 'big'
                                    ? 'bg-fuchsia-500/15 border-fuchsia-500/45 text-fuchsia-700 dark:text-fuchsia-300'
                                    : googleScaleBadge.level === 'rate_limited'
                                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 font-medium'
                                      : googleScaleBadge.level === 'big_candidate'
                                        ? 'bg-violet-500/15 border-violet-500/40 text-violet-700 dark:text-violet-300'
                                        : googleScaleBadge.level === 'low_38'
                                          ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-700 dark:text-cyan-300 font-semibold'
                                          : 'bg-sky-500/10 border-sky-500/30 text-sky-700 dark:text-sky-300 font-medium'
                                }`}
                                title={googleScaleBadge.hint}
                              >
                                {googleScaleBadge.badge}
                              </span>
                            )}

                            {vertexClaudeBadge && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-purple-500/15 border-purple-500/40 text-purple-700 dark:text-purple-300"
                                title={vertexClaudeBadge.hint}
                              >
                                {vertexClaudeBadge.badge}
                              </span>
                            )}

                            {vertexStatusWarnBadge && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                  vertexStatusWarnBadge.tone === 'rose'
                                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-200'
                                }`}
                                title={vertexStatusWarnBadge.hint}
                              >
                                {vertexStatusWarnBadge.badge}
                              </span>
                            )}

                            {vertexRegionBadge && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                  vertexRegionBadge.kind === 'billing'
                                    ? 'bg-teal-500/15 border-teal-500/40 text-teal-700 dark:text-teal-300'
                                    : 'bg-indigo-500/10 border-indigo-500/30 text-indigo-700 dark:text-indigo-300'
                                }`}
                                title={vertexRegionBadge.hint}
                              >
                                {vertexRegionBadge.badge}
                              </span>
                            )}

                            {/* Azure OpenAI / Azure Claude per-field supply controls */}
                            {azureInfo && (
                              <>
                                {azureInfo.urlStatus === 'ok' ? (
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-[10px] text-emerald-700 dark:text-emerald-300">
                                    合规域名
                                  </span>
                                ) : azureInfo.urlStatus === 'legacy_openai_only' ? (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-[10px] text-amber-700 dark:text-amber-300"
                                    title="仅接受 cognitiveservices.azure.com 或 services.ai.azure.com"
                                  >
                                    旧 openai 域名
                                  </span>
                                ) : (
                                  <span className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-[10px] text-amber-700 dark:text-amber-300">
                                    非标准域名
                                  </span>
                                )}

                                {azureInfo.urlStatus === 'ok' && azureInfo.batchLine && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copySingleCredentialField(azureInfo.batchLine, '批量行 (Key URL)', {
                                        itemForMarkRead: c,
                                      })
                                    }
                                    title={`复制表单批量格式：${azureInfo.batchLine}`}
                                    className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                                  >
                                    复制批量行
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void copySingleCredentialField(azureInfo.apiKey, 'API Key')}
                                  className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                >
                                  复制 Key
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copySingleCredentialField(
                                      azureInfo.formUrl,
                                      group === 'azure_claude' ? 'Claude URL' : azureInfo.urlStatus === 'ok' ? '合规 URL' : '原 URL',
                                    )
                                  }
                                  className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                >
                                  {group === 'azure_claude'
                                    ? '复制 Claude URL'
                                    : azureInfo.urlStatus === 'ok'
                                      ? '复制 URL'
                                      : '复制原 URL'}
                                </button>
                                {group === 'azure_oai' &&
                                  azureInfo.urlStatus === 'legacy_openai_only' &&
                                  azureInfo.inferredCognitiveUrl && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void copySingleCredentialField(
                                          azureInfo.inferredCognitiveUrl,
                                          '推测 cognitive URL（请确认可用）',
                                        )
                                      }
                                      title={`推测同名域名 ${azureInfo.inferredCognitiveUrl}（未实测确认前仅供参考）`}
                                      className="px-1.5 py-0.5 rounded border border-dashed border-amber-500/50 bg-amber-500/10 hover:bg-amber-500/20 text-[10px] text-amber-700 dark:text-amber-300"
                                    >
                                      试填 cognitive URL
                                    </button>
                                  )}
                              </>
                            )}

                            {/* AWS Bedrock per-field supply controls */}
                            {awsInfo && (
                              <>
                                {awsInfo.subtype === 'absk' && (
                                  <>
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-[10px] text-emerald-700 dark:text-emerald-300">
                                      ABSK
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void copySingleCredentialField(awsInfo.accessKey, 'ABSK Key', {
                                          itemForMarkRead: c,
                                        })
                                      }
                                      className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                                    >
                                      复制 ABSK
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void copySingleCredentialField(awsInfo.region, 'Region')}
                                      className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                    >
                                      {awsInfo.region}
                                    </button>
                                  </>
                                )}
                                {awsInfo.subtype === 'akia' && (
                                  <>
                                    <span className="px-1.5 py-0.5 rounded bg-sky-500/10 border border-sky-500/30 text-[10px] text-sky-700 dark:text-sky-300">
                                      AKIA+SK
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => void copySingleCredentialField(awsInfo.accessKey, 'Access Key (AK)')}
                                      className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                    >
                                      复制 AK
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void copySingleCredentialField(awsInfo.secretKey, 'Secret Key (SK)', {
                                          itemForMarkRead: c,
                                        })
                                      }
                                      className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                    >
                                      复制 SK
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void copySingleCredentialField(awsInfo.region, 'Region')}
                                      className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                    >
                                      {awsInfo.region}
                                    </button>
                                  </>
                                )}
                                {awsInfo.subtype === 'asia' && (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-rose-500/10 border border-rose-500/30 text-[10px] text-rose-600 dark:text-rose-300"
                                    title="临时会话令牌，仅支持 ABSK 或长期 AKIA+SK"
                                  >
                                    临时 ASIA
                                  </span>
                                )}
                              </>
                            )}

                            {/* Google Vertex per-row controls */}
                            {vertexInfo && (
                              <>
                                {vertexInfo.subtype === 'adc_json' ? (
                                  <>
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-[10px] text-emerald-700 dark:text-emerald-300">
                                      ADC JSON{vertexInfo.projectId ? ` · ${vertexInfo.projectId}` : ''}
                                    </span>
                                    {vertexStats &&
                                      vertexInfo.projectId &&
                                      (vertexStats.projectCounts.get(vertexInfo.projectId.toLowerCase()) || 0) > 1 && (
                                        <span
                                          className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[10px] font-medium text-amber-800 dark:text-amber-200 tabular-nums"
                                          title={`共有 ${vertexStats.projectCounts.get(vertexInfo.projectId.toLowerCase())} 份 JSON 属于同一 GCP 项目（${vertexInfo.projectId}），它们共享同一账单与配额；可用分组标题栏「按项目去重下载」仅保留每项目最优 1 份`}
                                        >
                                          同项目×{vertexStats.projectCounts.get(vertexInfo.projectId.toLowerCase())}
                                        </span>
                                      )}
                                    {vertexInfo.valid && (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void copySingleCredentialField(vertexInfo.prettyJson, 'ADC JSON', {
                                              itemForMarkRead: c,
                                            })
                                          }
                                          className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                                        >
                                          复制 JSON
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => void downloadVertexJsonBatch([c])}
                                          className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                        >
                                          下载 .json
                                        </button>
                                      </>
                                    )}
                                  </>
                                ) : vertexInfo.subtype === 'api_key' ? (
                                  <>
                                    <span className="px-1.5 py-0.5 rounded bg-sky-500/10 border border-sky-500/30 text-[10px] text-sky-700 dark:text-sky-300">
                                      Vertex Key
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void copySingleCredentialField(vertexInfo.apiKey, 'Vertex API Key', {
                                          itemForMarkRead: c,
                                        })
                                      }
                                      className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-[10px] text-ink-secondary hover:text-ink"
                                    >
                                      复制 Key
                                    </button>
                                  </>
                                ) : null}
                              </>
                            )}
                          </span>

                          {group === 'sk' && c.domain && !c.ai_tag?.base_url && (
                            <span
                              className="select-none ml-1.5 px-1.5 py-0.5 rounded bg-brand-soft/40 text-[10px] font-mono text-brand-fg align-middle"
                              style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                              title="提取时关联的来源站点域名"
                            >
                              {c.domain}
                            </span>
                          )}
                          <span
                            onMouseDown={(e) => e.preventDefault()}
                            className={`select-none ml-2 inline-flex items-center gap-1.5 text-[10px] font-sans text-ink-muted transition-opacity align-middle ${
                              probingCredIds[c.id] ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {credVaultMode === 'archived' && c.archived_at && (
                              <span className="px-1.5 py-0.5 rounded bg-subtle text-[10px] text-ink-muted">
                                归档 {c.archived_at.slice(5, 16).replace('T', ' ')}
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={Boolean(probingCredIds[c.id])}
                              onClick={() =>
                                void handleProbeCredentialsSubset([c], '单条凭据', { rowId: c.id })
                              }
                              title={
                                aiClassifyStatus?.zero_cost_only
                                  ? '强制实时零消费重测此条凭据（跳过缓存）'
                                  : '强制实时深度验活此条凭据（验证最新可用性与额度，跳过缓存）'
                              }
                              className="px-1.5 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20 inline-flex items-center gap-0.5 disabled:opacity-50"
                            >
                              {probingCredIds[c.id] ? (
                                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              ) : (
                                <Zap className="w-2.5 h-2.5" />
                              )}
                              <span>{probingCredIds[c.id] ? '验活中…' : '验活'}</span>
                            </button>
                            {(c.kind === 'vertex_sa_json' ||
                              (c.provider_group === 'vertex' && c.secret?.trim().startsWith('{'))) && (
                              <button
                                type="button"
                                disabled={Boolean(probingCredIds[c.id])}
                                onClick={() =>
                                  void handleProbeCredentialsSubset([c], 'Vertex 深度体检', {
                                    rowId: c.id,
                                    deepAudit: true,
                                  })
                                }
                                title="显式深度体检：额外查询账单币种、RPM 配额及 Claude 开通状态（日常验活默认静默跳过管理面 API 防风控）"
                                className="px-1.5 py-0.5 rounded border border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20 inline-flex items-center gap-0.5 disabled:opacity-50"
                              >
                                <span>深度体检</span>
                              </button>
                            )}
                            {c.ai_tag?.tier === 'low_tier' && isGoogleLowTierCandidate(c) && (
                              <button
                                type="button"
                                disabled={Boolean(probingCredIds[c.id])}
                                onClick={() =>
                                  void handleProbeCredentialsSubset([c], 'Gemini 深度体检', {
                                    rowId: c.id,
                                    deepAudit: true,
                                  })
                                }
                                title="显式深度体检：优先复查 gemini-4-neon 能否复活回付费，并实测是否支持 gemini-3.8-flash / gemini-4-hydrogen"
                                className="px-1.5 py-0.5 rounded border border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20 inline-flex items-center gap-0.5 disabled:opacity-50"
                              >
                                <span>深测 3.8/4H</span>
                              </button>
                            )}
                            {c.secret && (
                              <button
                                type="button"
                                onClick={() =>
                                  void copyCredentialsBatch([c], '单条记录', {
                                    mode: credCopyMode,
                                    strictSupply: false,
                                  })
                                }
                                className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-ink"
                              >
                                复制单条
                              </button>
                            )}
                            {credVaultMode === 'active' && c.secret && (
                              <>
                                <button
                                  type="button"
                                  disabled={markingHarvested}
                                  onClick={() =>
                                    void setCredentialsHarvestState(
                                      [c.secret],
                                      !c.is_harvested,
                                      !c.is_harvested ? '已设为已读' : '已恢复为未读',
                                    )
                                  }
                                  title={c.is_harvested ? '将此凭据重新标为未读' : '将此凭据标为已读'}
                                  className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-ink disabled:opacity-40"
                                >
                                  {c.is_harvested ? '标为未读' : '标为已读'}
                                </button>
                                {!c.rotation_entry ? (
                                  <button
                                    type="button"
                                    disabled={rotationSubmitting || c.ai_tag?.tier === 'mock'}
                                    onClick={() => void handleAddToRotationPool([c])}
                                    title="引入到 New API 隔离轮转池 (fleet-pool)，新任务将优先消耗高优轮转链额度"
                                    className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
                                  >
                                    ⚡ 加入轮转池
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={rotationSubmitting}
                                    onClick={() => void handleRemoveFromRotationPool([c])}
                                    title="从 New API 隔离轮转池与高优轮转链移出（删除对应渠道）"
                                    className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 disabled:opacity-40"
                                  >
                                    移出轮转
                                  </button>
                                )}
                              </>
                            )}
                            {credVaultMode === 'active' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={() => void handleDismissCredentials([c], '单条凭据', { skipConfirm: true })}
                                  title="移入历史归档库（加密保存快照，且旧节点再次同步不会回流）"
                                  className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-brand-fg hover:border-brand/40"
                                >
                                  归档
                                </button>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={() =>
                                    void handleDismissCredentials([c], '单条凭据', {
                                      skipConfirm: true,
                                      purgeOnly: true,
                                    })
                                  }
                                  title="彻底清理此条并仅留 SHA-256 防回流哈希（不进历史归档库，适合快速清理已失效/废 Key）"
                                  className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-rose-500 hover:border-rose-500/40"
                                >
                                  清理
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={() => void handleRestoreDismissed([c], '单条凭据')}
                                  title="移回当前活跃池"
                                  className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-brand-fg hover:border-brand/40"
                                >
                                  移回活跃池
                                </button>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={() =>
                                    void handleDismissCredentials([c], '单条归档凭据', {
                                      skipConfirm: true,
                                      purgeOnly: true,
                                    })
                                  }
                                  title="彻底抹除此归档明文，仅留 SHA-256 防回流哈希"
                                  className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-rose-500 hover:border-rose-500/40"
                                >
                                  抹除明文
                                </button>
                              </>
                            )}
                            {c.sources[0] && (
                              <button
                                type="button"
                                onClick={() => jumpToCredentialSourceSession(c.sources[0])}
                                title="跳转回产出该记录的原节点会话查看网关地址与上下文"
                                className="px-1.5 py-0.5 rounded border border-line bg-surface text-brand-fg hover:underline inline-flex items-center gap-0.5"
                              >
                                <span>
                                  {c.sources[0].node_name} · {c.sources[0].task_name || `#${c.sources[0].task_id}`}
                                </span>
                                <ExternalLink className="w-2.5 h-2.5" />
                              </button>
                            )}
                          </span>
                        </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Manual Pick Mode Toolbar */}
              <div className="sticky top-0 z-20 bg-surface/95 backdrop-blur border border-line rounded-xl p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-ink">
                      手动点选挑拣（已勾选 {visibleCredentials.filter((c) => selectedCredIds[c.id]).length} /{' '}
                      {visibleCredentials.length}）
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const next: Record<string, boolean> = { ...selectedCredIds };
                        for (const c of visibleCredentials) next[c.id] = true;
                        setSelectedCredIds(next);
                      }}
                      className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                    >
                      全选当前
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedCredIds({})}
                      className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                    >
                      清空勾选
                    </button>
                    <button
                      type="button"
                      onClick={() => setCredSelectMode(false)}
                      className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                    >
                      退出多选
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0}
                      onClick={() => {
                        const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                        void copyCredentialsBatch(picked, `已勾选记录 (${picked.length} 条)`, {
                          mode: credCopyMode,
                          strictSupply: false,
                        });
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                    >
                      <Copy className="w-3 h-3" /> 复制已勾选 (
                      {visibleCredentials.filter((c) => selectedCredIds[c.id]).length})
                    </button>

                    <button
                      type="button"
                      disabled={
                        markingHarvested || visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                      }
                      onClick={() => {
                        const secrets = visibleCredentials
                          .filter((c) => selectedCredIds[c.id])
                          .map((c) => c.secret)
                          .filter(Boolean);
                        void setCredentialsHarvestState(secrets, true);
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> 设为已读
                    </button>

                    <button
                      type="button"
                      disabled={
                        markingHarvested ||
                        visibleCredentials.filter((c) => selectedCredIds[c.id] && c.is_harvested).length === 0
                      }
                      onClick={() => {
                        const secrets = visibleCredentials
                          .filter((c) => selectedCredIds[c.id] && c.is_harvested)
                          .map((c) => c.secret)
                          .filter(Boolean);
                        void setCredentialsHarvestState(secrets, false);
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      <RotateCcw className="w-3 h-3" /> 恢复未读
                    </button>

                    <button
                      type="button"
                      disabled={
                        probingSelected || visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                      }
                      onClick={() => {
                        const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                        void handleProbeCredentialsSubset(picked, `已勾选 (${picked.length} 条)`, {
                          isSelectedBatch: true,
                        });
                      }}
                      title={
                        aiClassifyStatus?.zero_cost_only
                          ? '对已勾选凭据强制实时零消费重测'
                          : '对已勾选凭据强制实时深度验活（跳过缓存）'
                      }
                      className="px-2.5 py-1 text-[11px] rounded-lg border border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300 hover:bg-sky-500/25 inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      {probingSelected ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Zap className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {probingSelected
                          ? '勾选验活中…'
                          : `勾选验活 (${visibleCredentials.filter((c) => selectedCredIds[c.id]).length})`}
                      </span>
                    </button>

                    {credVaultMode === 'active' ? (
                      <>
                        <button
                          type="button"
                          disabled={
                            rotationSubmitting ||
                            visibleCredentials.filter(
                              (c) => selectedCredIds[c.id] && c.rotation_entry?.status !== 'active',
                            ).length === 0
                          }
                          onClick={() => {
                            const picked = visibleCredentials.filter(
                              (c) => selectedCredIds[c.id] && c.rotation_entry?.status !== 'active',
                            );
                            void handleAddToRotationPool(picked);
                          }}
                          className="px-2.5 py-1 text-[11px] rounded-lg border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 inline-flex items-center gap-1 disabled:opacity-40"
                          title="将所选且尚未入池的凭据批量引入 New API 隔离轮转池（新任务优先消耗该轮转链）"
                        >
                          <Zap className="w-3.5 h-3.5" /> 勾选加入轮转池 (
                          {
                            visibleCredentials.filter(
                              (c) => selectedCredIds[c.id] && c.rotation_entry?.status !== 'active',
                            ).length
                          }
                          )
                        </button>
                        <button
                          type="button"
                          disabled={
                            dismissingCredentials || visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                          }
                          onClick={() => {
                            const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                            void handleDismissCredentials(picked, '已勾选凭据');
                          }}
                          className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                        >
                          <Archive className="w-3.5 h-3.5" /> 归档已勾选 (
                          {visibleCredentials.filter((c) => selectedCredIds[c.id]).length})
                        </button>
                        <button
                          type="button"
                          disabled={
                            dismissingCredentials || visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                          }
                          onClick={() => {
                            const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                            void handleDismissCredentials(picked, '已勾选凭据', { purgeOnly: true });
                          }}
                          className="px-2.5 py-1 text-[11px] rounded-lg border border-rose-500/40 text-rose-500 hover:bg-rose-500/10 inline-flex items-center gap-1 disabled:opacity-40"
                          title="彻底清理已勾选凭据并仅留 SHA-256 防重哈希（不进历史归档库）"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> 仅留防重清理勾选
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={
                            dismissingCredentials ||
                            visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                          }
                          onClick={() => {
                            const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                            void handleRestoreDismissed(picked, '已勾选归档凭据');
                          }}
                          className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                        >
                          <RotateCcw className="w-3.5 h-3.5" /> 勾选移回活跃池 (
                          {visibleCredentials.filter((c) => selectedCredIds[c.id]).length})
                        </button>
                        <button
                          type="button"
                          disabled={
                            dismissingCredentials ||
                            visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                          }
                          onClick={() => {
                            const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                            void handleDismissCredentials(picked, '已勾选归档凭据', { purgeOnly: true });
                          }}
                          className="px-2.5 py-1 text-[11px] rounded-lg border border-rose-500/40 text-rose-500 hover:bg-rose-500/10 inline-flex items-center gap-1 disabled:opacity-40"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> 抹除勾选明文
                        </button>
                      </>
                    )}

                    <div
                      className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 text-[11px]"
                      title="切换批量复制输出为「表单直填（纯格式）」或「对账转发」"
                    >
                      <button
                        type="button"
                        onClick={() => updateCredCopyMode('supply')}
                        className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                          credCopyMode === 'supply'
                            ? 'bg-emerald-600 text-white shadow-sm'
                            : 'text-ink-secondary hover:text-ink'
                        }`}
                      >
                        表单直填
                      </button>
                      <button
                        type="button"
                        onClick={() => updateCredCopyMode('audit')}
                        className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                          credCopyMode === 'audit'
                            ? 'bg-surface text-ink shadow-sm border border-line/80'
                            : 'text-ink-secondary hover:text-ink'
                        }`}
                      >
                        对账转发
                      </button>
                    </div>

                    {credCopyMode === 'audit' && (
                      <label
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer select-none ${
                          credCopyWithMeta
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                            : 'bg-subtle border-line text-ink-secondary'
                        }`}
                        title="勾选后，复制自动附带「付费/免费/实测说明」"
                      >
                        <input
                          type="checkbox"
                          checked={credCopyWithMeta}
                          onChange={(e) => updateCredCopyWithMeta(e.target.checked)}
                        />
                        <span>带分级/备注</span>
                      </label>
                    )}

                    <label
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer select-none ${
                        autoMarkReadOnCopy
                          ? 'bg-brand-soft/60 border-brand-fg/30 text-brand-fg'
                          : 'bg-subtle border-line text-ink-secondary'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={autoMarkReadOnCopy}
                        onChange={(e) => updateAutoMarkReadOnCopy(e.target.checked)}
                      />
                      <span>复制即标已读</span>
                    </label>
                  </div>
                </div>
              </div>

              {groupedCredentials.map(({ group, items }) => {
                const meta = SUPPLY_PROVIDER_META[group];
                return (
                <div key={group} className="bg-surface border border-line rounded-xl overflow-hidden">
                  <div className="px-4 py-2 border-b border-line bg-subtle/50 flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">
                        {meta.label} ({items.length} 条 · 未读 {items.filter((x) => !x.is_harvested).length})
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-subtle border border-line/70 text-[10px] text-ink-secondary">
                        {meta.pasteHint}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void copyCredentialsBatch(items, `${meta.label} (${items.length} 条)`, {
                          mode: credCopyMode,
                          strictSupply: credCopyMode === 'supply' && meta.isSupplySupported,
                        })
                      }
                      className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                    >
                      复制本组 ({items.length})
                    </button>
                  </div>
                  <div className="divide-y divide-line">
                    {items.map((c) => {
                      const checked = Boolean(selectedCredIds[c.id]);
                      return (
                        <label
                          key={c.id}
                          className={`px-4 py-2 flex items-center justify-between gap-3 cursor-pointer ${
                            checked ? 'bg-brand-soft/40' : 'hover:bg-subtle/50'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setSelectedCredIds((prev) => ({ ...prev, [c.id]: e.target.checked }))
                              }
                            />
                            <span
                              className={`font-mono break-all ${
                                c.is_harvested ? 'text-ink-muted opacity-55' : 'text-ink'
                              }`}
                            >
                              {formatCredentialLine(c)}
                            </span>
                            {c.is_harvested && (
                              <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted shrink-0">
                                已读
                              </span>
                            )}
                            {group === 'sk' && (c.kind === 'llm_gateway' || /^gateway\|/i.test(c.secret)) && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-teal-500/15 border border-teal-500/35 text-[10px] font-medium text-teal-700 dark:text-teal-300 shrink-0"
                                title="已实测可用的免密网关（归入中转/网关区，含已验明付费或低阶模型）"
                              >
                                免密网关
                              </span>
                            )}
                            {c.ai_tag && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border shrink-0 ${
                                  c.ai_tag.tier === 'paid'
                                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                    : c.ai_tag.tier === 'low_tier'
                                      ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-700 dark:text-cyan-300'
                                      : c.ai_tag.tier === 'free'
                                        ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
                                        : c.ai_tag.tier === 'invalid'
                                          ? 'bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                          : 'bg-subtle border-line text-ink-muted'
                                }`}
                              >
                                {c.ai_tag.tier === 'paid'
                                  ? '付费'
                                  : c.ai_tag.tier === 'low_tier'
                                    ? '仅低阶'
                                    : c.ai_tag.tier === 'free'
                                      ? '免费受限'
                                      : c.ai_tag.tier === 'invalid'
                                        ? '已失效'
                                        : '待核验'}
                                {c.ai_tag.sub_provider &&
                                (group === 'sk' ||
                                  group === 'other_ai' ||
                                  group === 'other' ||
                                  c.ai_tag.sub_provider !== (SUPPLY_PROVIDER_META[group]?.label || ''))
                                  ? ` · ${c.ai_tag.sub_provider}`
                                  : ''}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {c.sources.slice(0, 2).map((src, i) => (
                              <span
                                key={i}
                                className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted"
                              >
                                {src.node_name} · {src.task_name || `#${src.task_id}`}
                              </span>
                            ))}
                            {c.secret && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  void copyCredentialsBatch([c], '单条记录', {
                                    mode: credCopyMode,
                                    strictSupply: false,
                                  });
                                }}
                                className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                              >
                                复制
                              </button>
                            )}
                            {credVaultMode === 'active' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleDismissCredentials([c], '单条凭据', { skipConfirm: true });
                                  }}
                                  title="移入历史归档库（加密保存快照，旧节点再次同步不会回流）"
                                  className="px-2 py-0.5 rounded border border-line bg-surface text-[11px] text-ink-secondary hover:text-brand-fg hover:border-brand/40"
                                >
                                  归档
                                </button>
                                <button
                                  type="button"
                                  disabled={dismissingCredentials}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleDismissCredentials([c], '单条凭据', {
                                      skipConfirm: true,
                                      purgeOnly: true,
                                    });
                                  }}
                                  title="彻底清理此条并仅留 SHA-256 防回流哈希（不进历史归档库）"
                                  className="px-2 py-0.5 rounded border border-line bg-surface text-[11px] text-ink-secondary hover:text-rose-500 hover:border-rose-500/40"
                                >
                                  清理
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={dismissingCredentials}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleDismissCredentials([c], '单条归档凭据', {
                                    skipConfirm: true,
                                    purgeOnly: true,
                                  });
                                }}
                                title="彻底抹除此归档明文，仅留 SHA-256 防回流哈希"
                                className="px-2 py-0.5 rounded border border-line bg-surface text-[11px] text-ink-secondary hover:text-rose-500 hover:border-rose-500/40"
                              >
                                抹除
                              </button>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 3b: Full-Cluster OAuth & Subscription Account Pool */}
      {tab === 'accounts' && (
        <AccountPoolPanel
          activeAccounts={activeAccountItems}
          archivedAccounts={archivedAccountItems}
          loadingArchived={loadingArchivedCreds}
          nodes={nodes}
          revealSecrets={revealSecrets}
          onToggleRevealSecrets={() => setRevealSecrets((v) => !v)}
          highlightedCredId={highlightedCredId}
          onReloadAll={async () => {
            await Promise.all([loadHubData(), loadArchivedCredentials()]);
          }}
          dismissing={dismissingCredentials}
          onDismissAccounts={handleDismissCredentials}
          onRestoreAccounts={handleRestoreDismissed}
          onCopyText={copySingleCredentialField}
          notify={notify}
        />
      )}

      {/* Tab 3c: Dedicated Slack Token Pool */}
      {tab === 'slack' && (
        <SlackTokenPanel
          activeItems={activeSlackItems}
          archivedItems={archivedSlackItems}
          loadingArchived={loadingArchivedCreds}
          nodes={nodes}
          highlightedCredId={highlightedCredId}
          dismissing={dismissingCredentials}
          onDismissItems={handleDismissCredentials}
          onRestoreItems={handleRestoreDismissed}
          onCopyText={copySingleCredentialField}
        />
      )}

      {/* Tab 4: Archive Full-Text Search (with optional Task Isolation filter) */}
      {tab === 'archive' && (
        <div className="space-y-4">
          <div className="bg-surface border border-line rounded-xl p-4 flex flex-wrap gap-3 items-center">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={archiveQuery}
                onChange={(e) => setArchiveQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleArchiveSearch();
                }}
                placeholder="检索已归档对话、任务结论或工具输出..."
                className={`${INPUT_CLS} pl-9 text-xs`}
              />
            </div>
            {activeTask && (
              <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyActiveTaskArchive}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOnlyActiveTaskArchive(checked);
                    void handleArchiveSearch(checked);
                  }}
                />
                <span>仅限当前任务 (#{activeTask.taskId})</span>
              </label>
            )}
            <button
              type="button"
              disabled={searchingArchive}
              onClick={() => void handleArchiveSearch()}
              className={`px-4 h-9 text-xs ${BTN_PRIMARY}`}
            >
              {searchingArchive ? '检索中...' : '全文检索'}
            </button>
          </div>

          {archiveResults.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-xs text-ink-muted">
              未检索到匹配记录。
            </div>
          ) : (
            <div className="space-y-3">
              {archiveResults.map((item) => (
                <div
                  key={`${item.node_id}:${item.task_id}:${item.seq}`}
                  className="bg-surface border border-line rounded-xl p-4 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg font-medium">
                        {item.node_name}
                      </span>
                      <span className="font-mono text-ink-muted">
                        Task #{item.task_id} · {item.session_key} · #{item.seq}
                      </span>
                      <StatusBadge status={item.is_error ? 'error' : 'info'} label={item.tool || item.kind} />
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-ink-muted">{item.ts}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setDataSource('archive');
                          setActiveTask({ nodeId: item.node_id, taskId: item.task_id, initialSession: archivedChannel(item) });
                          setTaskViewTab('chat');
                          setTab('chat');
                        }}
                        className="text-brand-fg hover:underline"
                      >
                        在会话台查看
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpNativeTaskPanel(item.node_id, item.task_id)}
                        className="text-ink-secondary hover:text-ink hover:underline"
                      >
                        进入子面板 →
                      </button>
                    </div>
                  </div>
                  <div className="text-xs font-medium text-ink break-words">{item.summary}</div>
                  {item.detail && item.detail !== item.summary && (
                    <pre className="bg-subtle border border-line rounded-lg p-2.5 text-[11px] font-mono text-ink-secondary max-h-40 overflow-y-auto whitespace-pre-wrap break-all">
                      {item.detail}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <ConfirmModal
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        onConfirm={() => void changeTaskState('stop')}
        busy={pendingAction === 'stop'}
        title="停止任务"
        message={`确定停止 ${activeNodeName} 上的任务「${activeIndex?.task_name || activeTask?.taskName || activeTask?.taskId}」？`}
        confirmLabel="停止任务"
      />
      <ConfirmModal
        open={confirmForceComplete}
        onClose={() => setConfirmForceComplete(false)}
        onConfirm={() => void handleForceComplete()}
        busy={forceCompleting}
        title="强制结单"
        message={`确认强制结单 ${activeNodeName} 的任务「${activeIndex?.task_name || activeTask?.taskName || activeTask?.taskId}」？将终止未完成意图并转为已完成，自动触发凭据提取。`}
        confirmLabel="确认结单"
      />
      <Modal
        open={confirmDrainClose}
        onClose={() => !drainClosing && setConfirmDrainClose(false)}
        maxWidth="max-w-md"
        title="跑完当前即结单（收尾排水模式）"
        subtitle={`${activeNodeName} · ${activeIndex?.task_name || activeTask?.taskName || activeTask?.taskId}`}
      >
        <div className="p-5 space-y-4 text-xs">
          <p className="text-ink-secondary leading-relaxed">
            开启后将立即作废队列中尚未开始的 <code className="font-mono">open/paused</code> 意图并禁止 Planner 再派新任务，
            <strong className="text-ink">不打断当前正在运行的收尾 Worker</strong>；待它们执行完毕（或超过下方兜底时限）后，引擎自动转为「已完成」并触发凭据收获与自动补弹，无需人工回来二次确认。
          </p>
          <div className="space-y-1.5">
            <label className="block font-medium text-ink">兜底收尾超时（防止单个 Worker 无限卡死）</label>
            <div className="grid grid-cols-4 gap-2">
              {[
                { label: '10 分钟', value: 10 },
                { label: '15 分钟', value: 15 },
                { label: '30 分钟', value: 30 },
                { label: '不限时', value: 0 },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setDrainTimeoutMin(opt.value)}
                  className={`px-2 py-1.5 rounded-lg border text-center transition ${
                    drainTimeoutMin === opt.value
                      ? 'border-sky-500 bg-sky-500/15 text-sky-600 dark:text-sky-300 font-medium'
                      : 'border-line bg-subtle text-ink-secondary hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={drainClosing}
              onClick={() => setConfirmDrainClose(false)}
              className={`px-3 py-1.5 ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={drainClosing}
              onClick={() => void handleDrainClose()}
              className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-medium disabled:opacity-50"
            >
              {drainClosing ? '正在启动…' : '启动收尾结单'}
            </button>
          </div>
        </div>
      </Modal>
      <ConfirmModal
        open={clearLlmRecConfirmOpen}
        onClose={() => setClearLlmRecConfirmOpen(false)}
        onConfirm={() => void handleClearTaskLlmRecords()}
        busy={clearingLlmRecs}
        title="清空当前任务的 LLM 调用记录"
        message={`确定只删除节点「${activeNodeName}」任务 #${activeTask?.taskId || ''} 的 LLM 原始请求记录吗？同节点其他任务的记录不受任何影响。`}
        confirmLabel="确认删除"
      />

      {/* Dedicated Broadcast Message & Custom Templates Modal */}
      <Modal
        open={broadcastModalOpen}
        onClose={() => setBroadcastModalOpen(false)}
        maxWidth="max-w-3xl"
        title="群发消息"
        subtitle="选择目标任务与消息模板，并发发送给主 Agent"
      >
        <div className="p-5 space-y-4 text-xs">
          {/* 1. Target Tasks Quick Selector */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">
                1. 接收群发的任务（已选 {checkedList.length} / {filteredSessions.length}）
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('running')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  仅选运行中 ({filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running').length})
                </button>
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('active')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  运行中 + 已暂停 (
                  {filteredSessions.filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase())).length}
                  )
                </button>
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('all')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  全选 ({filteredSessions.length})
                </button>
                <button
                  type="button"
                  onClick={() => setCheckedTargets({})}
                  className="px-2 py-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  清空
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-line bg-subtle/40 p-2.5 max-h-28 overflow-y-auto flex flex-wrap gap-1.5">
              {checkedList.length === 0 ? (
                <span className="text-ink-muted">尚未勾选接收任务，可点击上方按钮快速选择或在左侧会话列表勾选。</span>
              ) : (
                checkedList.map((t) => (
                  <span
                    key={`${t.nodeId}:${t.taskId}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-line text-[11px] text-ink"
                  >
                    {t.label}
                    <button
                      type="button"
                      onClick={() =>
                        setCheckedTargets((prev) => {
                          const next = { ...prev };
                          delete next[`${t.nodeId}:${t.taskId}`];
                          return next;
                        })
                      }
                      className="text-ink-muted hover:text-rose-500"
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>

          {/* 2. Customizable Broadcast Message Templates */}
          <div className="space-y-2.5 pt-2 border-t border-line">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">2. 消息模板</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {selectedBroadcastTplId && (
                  <button
                    type="button"
                    onClick={() => {
                      const cur = broadcastTemplates.find((t) => t.id === selectedBroadcastTplId);
                      setBroadcastTplNameInput(cur?.name || '');
                      setBroadcastTplCategory(cur?.category || 'custom');
                      setBroadcastTplAutoDelay(Number(cur?.auto_collect_delay_sec || 0));
                      setBroadcastTplIsDefault(Boolean(cur?.is_default));
                      setEditingBroadcastTpl((v) => (v === 'edit' ? false : 'edit'));
                    }}
                    className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Sliders className="w-3 h-3" />
                    {editingBroadcastTpl === 'edit' ? '收起编辑' : '编辑当前模板'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBroadcastTplNameInput('');
                    setBroadcastTplCategory('custom');
                    setBroadcastTplAutoDelay(0);
                    setBroadcastTplIsDefault(false);
                    setEditingBroadcastTpl((v) => (v === 'new' ? false : 'new'));
                  }}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" />
                  {editingBroadcastTpl === 'new' ? '收起新建' : '新建模板'}
                </button>
                <button
                  type="button"
                  disabled={loadingBroadcastPresets}
                  onClick={() => void handleLoadBroadcastPresets('merge')}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  title="载入推荐模板（保留自定义模板）"
                >
                  <Sparkles className="w-3 h-3 text-brand-fg" />
                  {loadingBroadcastPresets ? '载入中…' : '载入预置'}
                </button>
              </div>
            </div>

            {/* Category filter strip */}
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setBroadcastCategoryFilter('all')}
                className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors ${
                  broadcastCategoryFilter === 'all'
                    ? 'bg-brand-soft border-brand/40 text-brand-fg font-medium'
                    : 'bg-surface border-line text-ink-muted hover:text-ink'
                }`}
              >
                全部 ({broadcastTemplates.length})
              </button>
              {BROADCAST_CATEGORY_ORDER.map((cat) => {
                const count = broadcastTemplates.filter((t) => (t.category || 'custom') === cat).length;
                if (count === 0) return null;
                const meta = BROADCAST_CATEGORY_META[cat];
                const active = broadcastCategoryFilter === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setBroadcastCategoryFilter(cat)}
                    className={`px-2 py-0.5 rounded-full text-[11px] border inline-flex items-center gap-1 transition-colors ${
                      active ? meta.badge + ' font-medium' : 'bg-surface border-line text-ink-muted hover:text-ink'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                    {meta.label} ({count})
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {broadcastTemplates
                .filter((tpl) => broadcastCategoryFilter === 'all' || (tpl.category || 'custom') === broadcastCategoryFilter)
                .map((tpl) => {
                  const active = selectedBroadcastTplId === tpl.id;
                  const meta = BROADCAST_CATEGORY_META[tpl.category || 'custom'];
                  const delaySec = Number(tpl.auto_collect_delay_sec || 0);
                  return (
                    <span
                      key={tpl.id}
                      className={`inline-flex items-center rounded-lg border text-xs transition-colors ${
                        active
                          ? 'bg-brand-soft border-brand text-brand-fg font-semibold'
                          : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => applyBroadcastTemplate(tpl)}
                        className="px-2.5 py-1.5 text-left inline-flex items-center gap-1.5"
                      >
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dot}`} />
                        <span>{tpl.name}</span>
                        {tpl.is_default && <span className="text-[10px] opacity-80">[默认]</span>}
                        {delaySec > 0 && (
                          <span className="text-[10px] px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 font-normal">
                            {delaySec}s回采
                          </span>
                        )}
                      </button>
                      {broadcastTemplates.length > 1 && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteBroadcastTemplate(tpl.id)}
                          className="pr-2 pl-0.5 text-ink-muted hover:text-rose-500"
                          title="删除该群发模板"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
            </div>

            {editingBroadcastTpl && (
              <div className="rounded-lg border border-line bg-subtle/40 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={broadcastTplNameInput}
                    onChange={(e) => setBroadcastTplNameInput(e.target.value)}
                    placeholder="输入模板名称（如：高危入口提 Key 专项）..."
                    className={`${INPUT_CLS} h-8 text-xs flex-1 min-w-[180px]`}
                  />
                  <select
                    aria-label="模板场景分类"
                    value={broadcastTplCategory}
                    onChange={(e) => setBroadcastTplCategory(e.target.value as BroadcastTemplateCategory)}
                    className={`${SELECT_CLS} h-8 text-xs w-auto px-2`}
                  >
                    {BROADCAST_CATEGORY_ORDER.map((cat) => (
                      <option key={cat} value={cat}>
                        分类：{BROADCAST_CATEGORY_META[cat].label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="发送后自动回采延时"
                    value={broadcastTplAutoDelay}
                    onChange={(e) => setBroadcastTplAutoDelay(Number(e.target.value))}
                    className={`${SELECT_CLS} h-8 text-xs w-auto px-2`}
                  >
                    <option value={0}>发后不延时回采</option>
                    <option value={20}>发后 20s 自动刷新凭据池</option>
                    <option value={25}>发后 25s 自动刷新凭据池</option>
                    <option value={30}>发后 30s 自动刷新凭据池</option>
                    <option value={45}>发后 45s 自动刷新凭据池</option>
                  </select>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={broadcastTplIsDefault}
                      onChange={(e) => setBroadcastTplIsDefault(e.target.checked)}
                    />
                    <span>设为默认模板</span>
                  </label>
                  <div className="flex items-center gap-2">
                    {editingBroadcastTpl === 'edit' && selectedBroadcastTplId && (
                      <button
                        type="button"
                        disabled={savingBroadcastTpl}
                        onClick={() => void handleSaveBroadcastTemplate(false)}
                        className={`px-3 h-8 text-xs ${BTN_PRIMARY}`}
                      >
                        覆盖保存当前模板
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={savingBroadcastTpl}
                      onClick={() => void handleSaveBroadcastTemplate(true)}
                      className={`px-3 h-8 text-xs ${editingBroadcastTpl === 'new' ? BTN_PRIMARY : BTN_SECONDARY}`}
                    >
                      另存为新模板
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 3. Message Body & Attachments */}
          <div className="space-y-2 pt-2 border-t border-line">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-ink">3. 群发信息正文</span>
                {broadcastTplAutoDelay > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] border bg-emerald-500/10 text-emerald-600 dark:text-emerald-300 border-emerald-500/25">
                    发送后 {broadcastTplAutoDelay}s 自动刷新凭据池与战果
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={uploadingChat}
                onClick={() => broadcastFileRef.current?.click()}
                className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Paperclip className="w-3 h-3" />
                {uploadingChat ? '上传中…' : '添加群发公共附件'}
              </button>
            </div>

            {broadcastAttachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {broadcastAttachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]"
                  >
                    <Paperclip className="w-3 h-3" /> {att.original_name} ({formatBytes(att.size_bytes)})
                    <button
                      type="button"
                      onClick={() => setBroadcastAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              rows={5}
              value={broadcastText}
              onChange={(e) => setBroadcastText(e.target.value)}
              placeholder="输入要并发发送给所选任务主 Agent 的消息内容..."
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          {/* Results feedback inside modal */}
          {broadcastResults && (
            <div className="rounded-lg border border-line bg-subtle/30 max-h-36 overflow-y-auto divide-y divide-line">
              {broadcastResults.map((r, i) => (
                <div key={i} className="px-3 py-2 flex items-center justify-between gap-2">
                  <span className="truncate text-ink">
                    {r.node_name} · #{r.task_id} {r.error ? `— ${r.error}` : ''}
                  </span>
                  <StatusBadge status={r.ok ? 'success' : 'failed'} label={r.ok ? '已送达' : '失败'} />
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
            <button
              type="button"
              onClick={() => setBroadcastModalOpen(false)}
              className={`px-3.5 py-2 ${BTN_SECONDARY}`}
            >
              关闭
            </button>
            <button
              type="button"
              disabled={
                broadcastSending ||
                uploadingChat ||
                checkedList.length === 0 ||
                (!broadcastText.trim() && broadcastAttachments.length === 0)
              }
              onClick={() => void handleSendBroadcast()}
              className={`px-4 py-2 inline-flex items-center gap-1.5 font-semibold ${BTN_ACCENT}`}
            >
              <Megaphone className="w-3.5 h-3.5" />
              {broadcastSending ? '正在并发群发…' : `立即群发 (${checkedList.length} 个任务)`}
            </button>
          </div>
        </div>
      </Modal>
      {/* Status Transition Auto-Prompt Rules Modal */}
      <Modal
        open={statusHooksModalOpen}
        onClose={() => setStatusHooksModalOpen(false)}
        maxWidth="max-w-4xl"
        title="状态自动指令"
        subtitle="任务状态变化时自动向主 Agent 发指令并回采战果，不影响存量任务。"
      >
        <div className="p-5 space-y-4 text-xs">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Left Column: Transition Rules List */}
            <div className="lg:col-span-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-ink">1. 状态流转触发规则</span>
                <button
                  type="button"
                  onClick={() => {
                    setCreatingCustomHook(true);
                    setHookDraftName('');
                    setHookDraftFrom('running');
                    setHookDraftTo('done');
                    setHookDraftEnabled(true);
                    setHookDraftPrompt('');
                    setHookDraftAutoCollect(true);
                    setHookDraftSkipManual(true);
                  }}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 自定义流转规则
                </button>
              </div>

              <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
                {statusHookRules.map((rule) => {
                  const selected = !creatingCustomHook && selectedHookId === rule.id;
                  return (
                    <div
                      key={rule.id}
                      onClick={() => selectHookIntoDraft(rule)}
                      className={`rounded-xl border p-3 cursor-pointer transition-colors space-y-1.5 ${
                        selected
                          ? 'border-brand bg-brand-soft/40'
                          : 'border-line bg-subtle/30 hover:bg-subtle/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-ink truncate">{rule.name}</span>
                        <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                          <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={rule.enabled}
                              onChange={(e) => void handleToggleHookRuleQuick(rule, e.target.checked)}
                            />
                            <span
                              className={`text-[11px] font-semibold ${
                                rule.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-ink-muted'
                              }`}
                            >
                              {rule.enabled ? '已开启' : '未启用'}
                            </span>
                          </label>
                          {!rule.is_builtin && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteCustomHook(rule.id)}
                              className="text-ink-muted hover:text-rose-500"
                              title="删除此自定义规则"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px]">
                        <span className="px-2 py-0.5 rounded bg-surface border border-line font-medium text-ink-secondary">
                          {statusLabels[rule.from_status] || rule.from_status}
                        </span>
                        <span className="text-ink-muted">→</span>
                        <span className="px-2 py-0.5 rounded bg-surface border border-line font-medium text-brand-fg">
                          {statusLabels[rule.to_status] || rule.to_status}
                        </span>
                      </div>

                      <p className="text-[11px] text-ink-muted line-clamp-2">{rule.prompt}</p>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Right Column: Rule Prompt & Template Editor */}
            <div className="lg:col-span-7 rounded-xl border border-line bg-subtle/20 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
                <span className="font-semibold text-ink">
                  {creatingCustomHook ? '新建自定义状态流转规则' : `2. 编辑规则：${hookDraftName || '未命名规则'}`}
                </span>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-surface border border-line cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftEnabled}
                    onChange={(e) => setHookDraftEnabled(e.target.checked)}
                  />
                  <span className="font-semibold text-ink">保存时启用此规则</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">规则名称</label>
                  <input
                    value={hookDraftName}
                    onChange={(e) => setHookDraftName(e.target.value)}
                    placeholder="例如：运行完成自动复核收口"
                    className={`${INPUT_CLS} h-8 text-xs`}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">切换前状态</label>
                  <select
                    value={hookDraftFrom}
                    disabled={!creatingCustomHook && Boolean(statusHookRules.find((r) => r.id === selectedHookId)?.is_builtin)}
                    onChange={(e) => setHookDraftFrom(e.target.value as CanonicalTaskStatus)}
                    className={`${SELECT_CLS} h-8 text-xs`}
                  >
                    <option value="running">运行中</option>
                    <option value="paused">已暂停</option>
                    <option value="queued">排队中</option>
                    <option value="any">任意前置状态</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">切换后目标状态</label>
                  <select
                    value={hookDraftTo}
                    disabled={!creatingCustomHook && Boolean(statusHookRules.find((r) => r.id === selectedHookId)?.is_builtin)}
                    onChange={(e) => setHookDraftTo(e.target.value as Exclude<CanonicalTaskStatus, 'any'>)}
                    className={`${SELECT_CLS} h-8 text-xs`}
                  >
                    <option value="done">已完成</option>
                    <option value="paused">已暂停</option>
                    <option value="failed">失败 / 超时</option>
                    <option value="stopped">已停止</option>
                    <option value="running">运行中</option>
                  </select>
                </div>
              </div>

              {/* Template Quick-Apply Bar */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-ink-secondary">快速套用自定义信息模板（点击填入下方输入框）：</span>
                  <button
                    type="button"
                    onClick={() => void handleSaveHookPromptAsTemplate()}
                    className="text-[11px] text-brand-fg hover:underline"
                  >
                    + 将当前提示词沉淀到模板库
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {broadcastTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setHookDraftPrompt(tpl.content)}
                      className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                    >
                      {tpl.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* Prompt Body */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-medium text-ink">自动发送给主 Agent 的提示词内容 *</label>
                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-ink-muted">
                    <span>可用变量：</span>
                    {['{task_name}', '{node_name}', '{from_status}', '{to_status}'].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setHookDraftPrompt((cur) => `${cur}${cur ? ' ' : ''}${v}`)}
                        className="px-1.5 py-0.5 rounded bg-surface border border-line font-mono hover:text-ink"
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  rows={5}
                  value={hookDraftPrompt}
                  onChange={(e) => setHookDraftPrompt(e.target.value)}
                  placeholder="输入状态切换后自动发给该任务主 Agent 的指令..."
                  className={`${TEXTAREA_CLS} text-xs`}
                />
              </div>

              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2 text-ink-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftAutoCollect}
                    onChange={(e) => setHookDraftAutoCollect(e.target.checked)}
                  />
                  <span>Agent 回复结束后，自动同步该任务最新战果汇总与凭据池数据</span>
                </label>
                <label className="flex items-center gap-2 text-ink-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftSkipManual}
                    onChange={(e) => setHookDraftSkipManual(e.target.checked)}
                  />
                  <span>人工在控制面板手动点击「暂停 / 停止」时不触发（仅任务自行切换状态时触发）</span>
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-line">
                <button
                  type="button"
                  disabled={savingHookRule}
                  onClick={() => void handleSaveHookDraft()}
                  className={`px-4 py-1.5 font-semibold ${BTN_PRIMARY}`}
                >
                  {savingHookRule ? '保存中…' : '保存当前规则配置'}
                </button>
              </div>
            </div>
          </div>

          {/* Recent Auto-Trigger Execution Logs */}
          <div className="pt-3 border-t border-line space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-ink">最近自动触发下发记录 ({statusHookLogs.length})</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadStatusHooksData(true)}
                  className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <RefreshCw className="w-3 h-3" /> 刷新记录
                </button>
                {statusHookLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleClearHookLogs()}
                    className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                  >
                    清空记录
                  </button>
                )}
              </div>
            </div>

            {statusHookLogs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line py-5 text-center text-ink-muted">
                暂无自动触发记录（启用上方规则后，后台每 30s 巡检发现状态跳变即会自动向对应任务主 Agent 发送指令）。
              </div>
            ) : (
              <div className="rounded-lg border border-line max-h-40 overflow-y-auto divide-y divide-line">
                {statusHookLogs.map((log) => (
                  <div key={log.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-ink">{log.node_name}</span>
                        <span className="font-mono text-brand-fg">{log.task_name}</span>
                        <span className="text-[11px] text-ink-muted">
                          ({statusLabels[log.from_status] || log.from_status} →{' '}
                          {statusLabels[log.to_status] || log.to_status})
                        </span>
                        <span className="text-[11px] text-ink-muted">· {log.rule_name}</span>
                      </div>
                      <div className="text-[11px] text-ink-muted truncate">
                        {log.error ? `异常：${log.error}` : log.prompt_preview}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11px] text-ink-muted tabular-nums">
                        {new Date(log.triggered_at).toLocaleTimeString()}
                      </span>
                      <StatusBadge
                        status={
                          log.status === 'sent'
                            ? 'success'
                            : log.status === 'failed'
                              ? 'failed'
                              : 'deploying'
                        }
                        label={
                          log.status === 'sent'
                            ? '已送达'
                            : log.status === 'retrying'
                              ? '忙碌重试中'
                              : log.status === 'failed'
                                ? '失败'
                                : '发送中'
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* Custom Session Collection & Background Auto-Sync Scope Modal */}
      <Modal
        open={collectModalOpen}
        onClose={() => {
          if (!savingCollectPrefs) setCollectModalOpen(false);
        }}
        title="同步与巡检范围"
        subtitle="指定要同步的节点和拉取内容"
        maxWidth="max-w-xl"
      >
        <div className="space-y-4 text-xs">
          {/* 1. Target Machines */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">
                1. 选择目标机器（{collectNodeIds.length === 0 ? `默认全部 ${nodes.length} 台` : `已选 ${collectNodeIds.length}/${nodes.length} 台`}）
              </span>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setCollectNodeIds([])}
                  className={`px-2 py-0.5 rounded border ${
                    collectNodeIds.length === 0
                      ? 'bg-primary text-primary-ink border-primary font-medium'
                      : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                  }`}
                >
                  全部机器 ({nodes.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const runningNodeSet = new Set(
                      sessionsIndex
                        .filter((s) => ['running', 'created', 'starting', 'in_progress'].includes(s.task_status.toLowerCase()))
                        .map((s) => s.node_id),
                    );
                    const ids = nodes.filter((n) => runningNodeSet.has(n.id)).map((n) => n.id);
                    if (ids.length > 0) setCollectNodeIds(ids);
                    else notify('error', '当前暂未发现有运行中任务的机器');
                  }}
                  className={`px-2 py-0.5 ${BTN_SECONDARY}`}
                >
                  仅选运行中机器
                </button>
                {collectNodeIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCollectNodeIds([])}
                    className="px-1.5 py-0.5 text-ink-muted hover:text-ink"
                  >
                    清空自选
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-48 overflow-y-auto p-2 rounded-lg border border-line bg-subtle/30">
              {nodes.map((n) => {
                const checked = collectNodeIds.includes(n.id);
                const runCnt = sessionsIndex.filter(
                  (s) =>
                    s.node_id === n.id &&
                    ['running', 'created', 'starting', 'in_progress'].includes(s.task_status.toLowerCase()),
                ).length;
                return (
                  <label
                    key={n.id}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border cursor-pointer select-none transition-colors ${
                      checked
                        ? 'bg-brand-soft/50 border-brand text-ink font-medium'
                        : collectNodeIds.length === 0
                          ? 'bg-surface border-line text-ink-secondary'
                          : 'bg-surface/50 border-line/60 text-ink-muted'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const on = e.target.checked;
                          setCollectNodeIds((prev) =>
                            on ? [...prev, n.id] : prev.filter((id) => id !== n.id),
                          );
                        }}
                      />
                      <span className="font-mono truncate">{n.name}</span>
                    </span>
                    {runCnt > 0 ? (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] shrink-0">
                        运行 {runCnt}
                      </span>
                    ) : (
                      <span className="text-[10px] text-ink-muted shrink-0">空闲</span>
                    )}
                  </label>
                );
              })}
            </div>
            <div className="text-[11px] text-ink-muted">
              不勾选节点则同步全部；勾选后仅同步所选节点。
            </div>
          </div>

          {/* 2. Collection Content */}
          <div className="space-y-2 pt-2 border-t border-line">
            <div className="font-semibold text-ink">2. 同步内容</div>
            <div className="space-y-1.5">
              <label className="flex items-start gap-2 p-2 rounded-lg border border-line bg-subtle/30 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={collectIncludeSessions}
                  onChange={(e) => setCollectIncludeSessions(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">同步会话列表</span>
                  <span className="text-[11px] text-ink-muted">更新任务状态、Worker 与 Token</span>
                </span>
              </label>

              <label className="flex items-start gap-2 p-2 rounded-lg border border-line bg-subtle/30 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={collectIncludeCredentials}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setCollectIncludeCredentials(checked);
                    if (checked) setCollectIncludeSessions(true);
                  }}
                />
                <span>
                  <span className="font-medium text-ink block">拉取对话正文与凭据</span>
                  <span className="text-[11px] text-ink-muted">取消勾选则仅刷新任务状态</span>
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                <label className="flex items-center gap-2 p-2 rounded-lg border border-line bg-surface cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={collectRunningOnly}
                    onChange={(e) => setCollectRunningOnly(e.target.checked)}
                  />
                  <span>仅拉取运行中任务</span>
                </label>

                <label className="flex items-center gap-2 p-2 rounded-lg border border-line bg-surface cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={collectSyncSnapshots}
                    onChange={(e) => setCollectSyncSnapshots(e.target.checked)}
                  />
                  <span>同步漏洞与总览</span>
                </label>
              </div>
            </div>
          </div>

          {/* 3. Sync to Background Auto-Sync */}
          <div className="pt-2 border-t border-line">
            <div className="p-2.5 rounded-lg border border-brand/30 bg-brand-soft/25 flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 cursor-pointer select-none font-medium text-ink">
                <input
                  type="checkbox"
                  checked={applyToAutoSync}
                  onChange={(e) => setApplyToAutoSync(e.target.checked)}
                />
                <span>同步应用到后台定时巡检</span>
              </label>
              {applyToAutoSync && (
                <div className="inline-flex items-center gap-1.5">
                  <span className="text-ink-secondary">周期</span>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    value={autoSyncIntervalDraft}
                    onChange={(e) => setAutoSyncIntervalDraft(Number(e.target.value) || 30)}
                    className="w-16 h-6 px-1.5 rounded border border-line bg-surface text-center font-mono text-ink"
                  />
                  <span className="text-ink-secondary">秒</span>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
            <button
              type="button"
              disabled={savingCollectPrefs}
              onClick={() => setCollectModalOpen(false)}
              className={`px-3 py-1.5 ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={savingCollectPrefs}
              onClick={() => void handleSaveCollectAndOptionalAutoSync(false)}
              className={`px-3 py-1.5 ${BTN_SECONDARY}`}
            >
              仅保存范围偏好
            </button>
            <button
              type="button"
              disabled={savingCollectPrefs || (!collectIncludeSessions && !collectIncludeCredentials && !collectSyncSnapshots)}
              onClick={() => void handleSaveCollectAndOptionalAutoSync(true)}
              className={`px-4 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <FolderSync className={`w-3.5 h-3.5 ${savingCollectPrefs ? 'animate-spin' : ''}`} />
              {savingCollectPrefs ? '执行中...' : '保存并立即收集'}
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={credLookupModalOpen}
        onClose={() => setCredLookupModalOpen(false)}
        title="凭据查重与补录"
        subtitle="比对当前活跃池、已归档与防重清理记录，支持补录缺失凭据"
        maxWidth="max-w-3xl"
      >
        <CredentialGlobalLookupPanel
          inputRef={credLookupInputRef}
          lookupQuery={credLookupQuery}
          onLookupQueryChange={setCredLookupQuery}
          revealSecrets={true}
          visibleActiveIds={new Set(visibleCredById.keys())}
          onLocateActiveItem={(item) => {
            setCredLookupModalOpen(false);
            handleLocateActiveCredential(item);
          }}
          onRestoreArchivedItem={async (item) => {
            await handleRestoreDismissed([item], '归档凭据');
          }}
          onSwitchToArchivedVault={(qTok) => {
            setCredLookupModalOpen(false);
            setCredVaultMode('archived');
            setSearch(qTok);
          }}
          onAfterManualAdd={async () => {
            await Promise.all([loadHubData(), loadArchivedCredentials()]);
          }}
          notify={notify}
        />
      </Modal>

      <Modal
        open={credProbeModalOpen}
        onClose={() => setCredProbeModalOpen(false)}
        title="验活设置与轮转池"
        subtitle="配置后台自动验活时机、风控策略、优先模型与 New API 隔离轮转池"
        maxWidth="max-w-2xl"
      >
        {(() => {
          const skipProvidersList = aiClassifyStatus?.skip_probe_providers ?? ['vertex', 'aws', 'ant'];
          const skipSet = new Set(skipProvidersList);
          const autoTiming = aiClassifyStatus?.auto_probe_timing ?? 'after_task_done';
          const deferredRunning = aiClassifyStatus?.deferred_running_count ?? 0;
          const targetModels = aiClassifyStatus?.target_probe_models;
          const oaiTop = targetModels?.openai?.[0] || 'gpt-6.3-astra';
          const claudeTop = (targetModels?.anthropic || ['claude-fable-5-2', 'claude-opus-5-5']).slice(0, 2).join('/');
          const geminiTop = targetModels?.gemini?.[0] || 'gemini-4-neon';
          const openTargetModelsModal = () => {
            const src = aiClassifyStatus?.target_probe_models || aiClassifyStatus?.default_target_probe_models;
            const keys = [
              'openai',
              'anthropic',
              'gemini',
              'vertex',
              'azure_openai',
              'azure_claude',
              'aws_bedrock',
              'aws_claude',
              'openrouter',
              'zhipu',
              'moonshot',
              'deepseek',
              'xai',
            ] as const;
            const draft: Record<string, string> = {};
            for (const k of keys) {
              draft[k] = Array.isArray(src?.[k]) ? src[k].join(', ') : '';
            }
            setTargetModelsDraft(draft);
            setCredProbeModalOpen(false);
            setTargetModelsModalOpen(true);
          };
          const providerOptions = [
            { id: 'vertex', label: 'Vertex' },
            { id: 'aws', label: 'AWS' },
            { id: 'ant', label: 'Anthropic' },
            { id: 'gemini', label: 'Gemini' },
            { id: 'oai', label: 'OpenAI' },
            { id: 'azure', label: 'Azure' },
          ] as const;

          return (
            <div className="space-y-4 text-xs">
              <div className="rounded-xl border border-line bg-subtle/40 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium text-ink">自动验活时机</div>
                    <div className="text-[11px] text-ink-muted">新凭据入池后的后台探活方式</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5">
                      <button
                        type="button"
                        disabled={triggeringAiClassify}
                        onClick={() => {
                          if (autoTiming !== 'after_task_done') {
                            void handleRunAiClassify({ autoProbeTiming: 'after_task_done' });
                          }
                        }}
                        className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                          autoTiming === 'after_task_done'
                            ? 'bg-primary text-primary-ink font-medium'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        结单后验活
                      </button>
                      <button
                        type="button"
                        disabled={triggeringAiClassify}
                        onClick={() => {
                          if (autoTiming !== 'realtime') {
                            void handleRunAiClassify({ autoProbeTiming: 'realtime' });
                          }
                        }}
                        className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                          autoTiming === 'realtime'
                            ? 'bg-primary text-primary-ink font-medium'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        实时验活
                      </button>
                    </div>
                  </div>
                </div>
                {autoTiming === 'after_task_done' && deferredRunning > 0 && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-300">
                    当前有 {deferredRunning} 条来自运行中任务的凭据，将在任务结束后自动验活。
                  </div>
                )}

                <div className="pt-2 border-t border-line/70 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-line cursor-pointer select-none">
                    <span>新凭据自动验活</span>
                    <input
                      type="checkbox"
                      checked={aiClassifyStatus?.auto_enabled !== false}
                      onChange={(e) => void handleRunAiClassify({ autoEnabled: e.target.checked })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-line cursor-pointer select-none">
                    <span>无效自动归档</span>
                    <input
                      type="checkbox"
                      checked={aiClassifyStatus?.auto_archive_invalid !== false}
                      onChange={(e) => void handleRunAiClassify({ autoArchiveInvalid: e.target.checked })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-line cursor-pointer select-none">
                    <span>仅零消费探活</span>
                    <input
                      type="checkbox"
                      checked={Boolean(aiClassifyStatus?.zero_cost_only)}
                      onChange={(e) => void handleRunAiClassify({ zeroCostOnly: e.target.checked })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-line cursor-pointer select-none">
                    <span>批量重探跳过已付费</span>
                    <input
                      type="checkbox"
                      checked={aiClassifyStatus?.skip_paid_on_bulk !== false}
                      onChange={(e) => void handleRunAiClassify({ skipPaidOnBulk: e.target.checked })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-line cursor-pointer select-none">
                    <span>
                      子机分散出口
                      <span className="ml-1 text-[10px] text-ink-muted">
                        ({(aiClassifyStatus?.egress_nodes_available ?? 0) > 0
                          ? `${aiClassifyStatus?.egress_nodes_available} 台`
                          : '直连'})
                      </span>
                    </span>
                    <input
                      type="checkbox"
                      checked={aiClassifyStatus?.distributed_egress !== false}
                      onChange={(e) => void handleRunAiClassify({ distributedEgress: e.target.checked })}
                    />
                  </label>
                </div>
              </div>

              <div className="rounded-xl border border-line bg-subtle/40 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium text-ink">跳过自动外联验活</div>
                    <div className="text-[11px] text-ink-muted">勾选厂商仅做本地校验，手动单条验活不受限</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {providerOptions.map((opt) => {
                    const checked = skipSet.has(opt.id);
                    return (
                      <label
                        key={opt.id}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border cursor-pointer select-none transition-colors ${
                          checked
                            ? 'bg-brand-soft border-brand/40 text-brand-fg font-medium'
                            : 'bg-surface border-line text-ink-secondary hover:text-ink'
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="w-3 h-3"
                          checked={checked}
                          disabled={triggeringAiClassify}
                          onChange={(e) => {
                            const next = new Set(skipSet);
                            if (e.target.checked) next.add(opt.id);
                            else next.delete(opt.id);
                            void handleRunAiClassify({ skipProbeProviders: Array.from(next) });
                          }}
                        />
                        <span>{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-xl border border-line bg-subtle/40 p-3.5 flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-medium text-ink">优先验活模型</div>
                  <div className="text-[11px] text-ink-muted font-mono truncate">
                    OAI {oaiTop} · Claude {claudeTop} · Gemini {geminiTop}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {aiClassifyStatus?.probe_service_configured && (
                    <span className="px-2 py-0.5 rounded-full border border-line bg-surface text-[10px] text-ink-secondary">
                      {aiClassifyStatus.probe_engine === 'remote_fallback' ? '内置探针降级' : '独立测活服务'}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={triggeringAiClassify}
                    onClick={openTargetModelsModal}
                    className={`px-3 py-1.5 text-xs ${BTN_SECONDARY}`}
                  >
                    编辑模型
                  </button>
                </div>
              </div>

              {rotationPoolStatus && (() => {
                const autoCfg = rotationPoolStatus.auto_pool_config ?? {
                  enabled: true,
                  target_groups: 'fleet-pool,default',
                  preferred_model: 'deepseek-flash' as const,
                  include_ds_relays: false,
                  include_flagship_relays: false,
                  min_balance_usd: 2,
                  min_balance_cny: 15,
                  high_balance_usd: 200,
                  high_balance_cny: 1500,
                  auto_cleanup_exhausted: true,
                  sync_interval_minutes: 15,
                };
                return (
                  <div className="rounded-xl border border-line bg-subtle/40 p-3.5 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        <div className="font-medium text-ink">
                          New API 隔离轮转池 ({rotationPoolStatus.group})
                        </div>
                        <div className="text-[11px] text-ink-muted tabular-nums">
                          OAI {rotationPoolStatus.summary.by_family.oai || 0} · Claude {rotationPoolStatus.summary.by_family.claude || 0} · Gemini {rotationPoolStatus.summary.by_family.gemini || 0}
                          {typeof rotationPoolStatus.opt_out_count === 'number' && rotationPoolStatus.opt_out_count > 0
                            ? ` · 已忽略 ${rotationPoolStatus.opt_out_count}`
                            : ''}
                          {!rotationPoolStatus.admin_auth_ready ? ' · 需在「模型 → 高级选项」配置管理员 Token' : ''}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={enlistingAutoPool || !rotationPoolStatus.admin_auth_ready}
                          onClick={() => void handleTriggerAutoEnlist()}
                          className={`px-2.5 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${enlistingAutoPool ? 'animate-spin' : ''}`} />
                          立即扫池入列
                        </button>
                        {rotationPoolStatus.summary.total > 0 && (
                          <button
                            type="button"
                            disabled={syncingRotationPool || !rotationPoolStatus.admin_auth_ready}
                            onClick={() => void handleSyncRotationPool()}
                            className={`px-2.5 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_SECONDARY}`}
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${syncingRotationPool ? 'animate-spin' : ''}`} />
                            同步渠道状态
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="pt-2.5 border-t border-line/60 space-y-2.5">
                      <div className="text-[11px] font-medium text-ink-secondary">
                        官方 DeepSeek 自动入池与清理（优先级：中小额官方 110 &gt; 大户官方 100；中转站仅支持手动加入）
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        <label className="flex items-center gap-2 rounded-lg border border-line/80 bg-surface/60 px-2.5 py-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            className="rounded border-line"
                            checked={autoCfg.enabled}
                            disabled={savingAutoPoolCfg}
                            onChange={(e) => void handleUpdateAutoPoolConfig({ enabled: e.target.checked })}
                          />
                          <span className="text-[11px] text-ink">官方 DeepSeek 自动加入轮转池</span>
                        </label>
                        <label className="flex items-center gap-2 rounded-lg border border-line/80 bg-surface/60 px-2.5 py-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            className="rounded border-line"
                            checked={autoCfg.auto_cleanup_exhausted}
                            disabled={savingAutoPoolCfg}
                            onChange={(e) =>
                              void handleUpdateAutoPoolConfig({ auto_cleanup_exhausted: e.target.checked })
                            }
                          />
                          <span className="text-[11px] text-ink">耗尽熔断后删渠道并标失效</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                        <label className="space-y-1">
                          <span className="block text-ink-muted">入池分组</span>
                          <select
                            className={`${SELECT_CLS} w-full py-1 text-[11px]`}
                            value={autoCfg.target_groups}
                            disabled={savingAutoPoolCfg}
                            onChange={(e) => void handleUpdateAutoPoolConfig({ target_groups: e.target.value })}
                          >
                            <option value="fleet-pool,default">fleet-pool,default (共享)</option>
                            <option value="fleet-pool">fleet-pool (仅本集群)</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="block text-ink-muted">默认映射模型</span>
                          <select
                            className={`${SELECT_CLS} w-full py-1 text-[11px]`}
                            value={autoCfg.preferred_model}
                            disabled={savingAutoPoolCfg}
                            onChange={(e) =>
                              void handleUpdateAutoPoolConfig({
                                preferred_model: e.target.value === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash',
                              })
                            }
                          >
                            <option value="deepseek-flash">deepseek-flash (省余额)</option>
                            <option value="deepseek-v4-pro">deepseek-v4-pro</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="block text-ink-muted">最低余额 ($ / ¥)</span>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              step="0.5"
                              className={`${INPUT_CLS} w-full py-1 px-1.5 text-[11px]`}
                              value={autoCfg.min_balance_usd}
                              disabled={savingAutoPoolCfg}
                              onChange={(e) =>
                                void handleUpdateAutoPoolConfig({ min_balance_usd: Math.max(0, Number(e.target.value) || 0) })
                              }
                            />
                            <input
                              type="number"
                              min={0}
                              step="1"
                              className={`${INPUT_CLS} w-full py-1 px-1.5 text-[11px]`}
                              value={autoCfg.min_balance_cny}
                              disabled={savingAutoPoolCfg}
                              onChange={(e) =>
                                void handleUpdateAutoPoolConfig({ min_balance_cny: Math.max(0, Number(e.target.value) || 0) })
                              }
                            />
                          </div>
                        </label>
                        <label className="space-y-1">
                          <span className="block text-ink-muted">大户分界 ($ / ¥)</span>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              step="10"
                              className={`${INPUT_CLS} w-full py-1 px-1.5 text-[11px]`}
                              value={autoCfg.high_balance_usd}
                              disabled={savingAutoPoolCfg}
                              onChange={(e) =>
                                void handleUpdateAutoPoolConfig({ high_balance_usd: Math.max(0, Number(e.target.value) || 0) })
                              }
                            />
                            <input
                              type="number"
                              min={0}
                              step="50"
                              className={`${INPUT_CLS} w-full py-1 px-1.5 text-[11px]`}
                              value={autoCfg.high_balance_cny}
                              disabled={savingAutoPoolCfg}
                              onChange={(e) =>
                                void handleUpdateAutoPoolConfig({ high_balance_cny: Math.max(0, Number(e.target.value) || 0) })
                              }
                            />
                          </div>
                        </label>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={targetModelsModalOpen}
        onClose={() => setTargetModelsModalOpen(false)}
        title="优先验活模型"
        subtitle="按逗号顺序优先直测顶级模型，无权限再降级测常规模型"
        maxWidth="max-w-2xl"
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {([
              { key: 'openai', label: 'OpenAI (官方)', placeholder: 'gpt-6.3-astra' },
              { key: 'anthropic', label: 'Anthropic (Claude)', placeholder: 'claude-fable-5-2, claude-opus-5-5' },
              { key: 'gemini', label: 'Google AI Studio (Gemini)', placeholder: 'gemini-4-neon' },
              { key: 'vertex', label: 'Google Vertex AI', placeholder: 'gemini-4-neon' },
              { key: 'azure_openai', label: 'Azure OpenAI', placeholder: 'gpt-6.3-astra, gpt-6.2-astra, gpt-6-astra, gpt-6-luna' },
              { key: 'azure_claude', label: 'Azure Claude', placeholder: 'claude-fable-5-2, claude-opus-5-5' },
              { key: 'aws_bedrock', label: 'AWS Bedrock', placeholder: 'openai.gpt-6.2-astra, amazon.nova-pro-v1:0' },
              { key: 'aws_claude', label: 'Claude on AWS', placeholder: 'anthropic.claude-opus-5-5, anthropic.claude-sonnet-5-5, anthropic.claude-opus-4-8, anthropic.claude-opus-4-7, anthropic.claude-opus-4-6' },
              { key: 'openrouter', label: 'OpenRouter', placeholder: 'openai/gpt-6.3-astra, anthropic/claude-opus-5-5' },
              { key: 'zhipu', label: '智谱 Zhipu', placeholder: 'glm-5.4' },
              { key: 'moonshot', label: 'Moonshot (Kimi)', placeholder: 'kimi-k3.1-pro-highspeed' },
              { key: 'deepseek', label: 'DeepSeek (V4.1 Flash)', placeholder: 'deepseek-flash' },
              { key: 'xai', label: 'xAI (Grok)', placeholder: 'grok-4.7, grok-4.5, grok-imagine-video' },
            ] as const).map((row) => (
              <div key={row.key} className="space-y-1">
                <label className="block text-[11px] font-medium text-ink-secondary">{row.label}</label>
                <input
                  type="text"
                  value={targetModelsDraft[row.key] ?? ''}
                  onChange={(e) =>
                    setTargetModelsDraft((prev) => ({
                      ...prev,
                      [row.key]: e.target.value,
                    }))
                  }
                  placeholder={row.placeholder}
                  className={`${INPUT_CLS} font-mono text-[11px]`}
                />
              </div>
            ))}
          </div>

          <div className="text-[11px] text-ink-muted bg-subtle/60 border border-line/70 rounded-lg px-3 py-2 leading-relaxed">
            多个模型用英文逗号分隔（最多 8 个），留空则自动按 `/v1/models` 选主力模型。
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line">
            <button
              type="button"
              disabled={triggeringAiClassify}
              onClick={async () => {
                await handleRunAiClassify({ resetTargetProbeModels: true });
                const defs = aiClassifyStatus?.default_target_probe_models;
                if (defs) {
                  const nextDraft: Record<string, string> = {};
                  for (const [k, arr] of Object.entries(defs)) {
                    nextDraft[k] = Array.isArray(arr) ? arr.join(', ') : '';
                  }
                  setTargetModelsDraft(nextDraft);
                }
                setTargetModelsModalOpen(false);
              }}
              className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>恢复 2026-12 顶级默认</span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={triggeringAiClassify}
                onClick={() => setTargetModelsModalOpen(false)}
                className={`px-3 py-1.5 ${BTN_SECONDARY}`}
              >
                取消
              </button>
              <button
                type="button"
                disabled={triggeringAiClassify}
                onClick={async () => {
                  await handleRunAiClassify({ targetProbeModels: targetModelsDraft });
                  setTargetModelsModalOpen(false);
                }}
                className={`px-4 py-1.5 ${BTN_PRIMARY}`}
              >
                保存目标模型
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {activeTask && (
        <TaskReportDrawer
          open={reportDrawerOpen}
          onClose={() => setReportDrawerOpen(false)}
          nodeId={activeTask.nodeId}
          nodeName={activeNodeName}
          taskId={activeTask.taskId}
          taskName={activeIndex?.task_name || activeTask.taskName}
          notify={notify}
        />
      )}

      <SafeDeleteTasksModal
        open={safeDeleteTargets.length > 0}
        targets={safeDeleteTargets}
        onClose={() => setSafeDeleteTargets([])}
        notify={notify}
        onDeleted={async ({ deletedKeys }) => {
          if (deletedKeys.length > 0) {
            const delSet = new Set(deletedKeys);
            setCheckedTargets((prev) => {
              const next = { ...prev };
              for (const k of deletedKeys) delete next[k];
              return next;
            });
            if (activeTask && delSet.has(`${activeTask.nodeId}:${activeTask.taskId}`)) {
              setActiveTask(null);
            }
            await Promise.all([refreshIndex(), loadHubData(), onRefresh()]);
          }
        }}
      />
    </div>
    </CredentialPoolBadgeProvider>
  );
};

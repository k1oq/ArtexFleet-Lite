import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Dices,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Package,
  RefreshCw,
  Rocket,
  RotateCcw,
  Terminal,
  Upload,
  XCircle,
} from 'lucide-react';
import { apiFetch, apiUploadStreamFile, openJobStream } from '../api';
import { AppleSegmented } from './AppleKit';
import { CopyButton } from './CopyButton';
import { Drawer } from './Drawer';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from './ui';
import type {
  AuthType,
  DeployMode,
  DeployResourceProfile,
  FleetSettings,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  LocalBundleInfo,
  NodePublic,
} from '../types';

export interface AddNodeDrawerProps {
  open: boolean;
  onClose: () => void;
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  defaults: HealthInfo['defaults'] | null;
  initialMode?: 'attach' | 'deploy';
  preselectedNodeIds?: string[];
  activeJobId?: string | null;
  onJobStarted?: (jobId: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type BatchUrlResultItem = {
  raw_url: string;
  normalized_url: string;
  ok: boolean;
  action: 'probed' | 'created' | 'merged' | 'failed';
  node?: NodePublic;
  version: string;
  auth_ok: boolean;
  tasks_count: number;
  error: string;
};

type BulkPreviewState = {
  preview: Array<{
    name: string;
    host: string;
    ssh_port: number;
    ssh_user: string;
    has_password: boolean;
    tags: string[];
  }>;
  errors: Array<{ line: number; raw: string; error: string }>;
};

/**
 * Strict static whitelist mapper for bulk-import parse errors (Bug #7).
 * Never echoes any substring of `err.raw` or `err.error` so plaintext passwords can never leak.
 */
export function sanitizeImportError(errMsg: string): string {
  const msg = String(errMsg || '');
  if (/端口|port/i.test(msg)) {
    return 'SSH 端口格式无效（请确认端口为 1~65535 的整数）';
  }
  if (/ipv6|缺少\s*\]/i.test(msg)) {
    return 'IPv6 地址格式无效';
  }
  if (/主机|地址|host/i.test(msg)) {
    return '服务器地址格式无效';
  }
  if (/缺少|不能为空|字段/i.test(msg)) {
    return '缺少主机或账号信息';
  }
  if (/重复|已存在|duplicate/i.test(msg)) {
    return '节点地址重复';
  }
  return '格式无效，请检查是否缺少参数或包含多余字符';
}

/**
 * Legacy export kept for backwards compatibility; never returns raw line content.
 */
export function redactSensitiveImportLine(_raw: string): string {
  return '已隐藏原始行';
}

/**
 * Normalizes user-friendly quick server lines (`IP`, `IP password`, `host:port:user:password`, CSV)
 * into lines accepted by `/api/nodes/bulk-import`.
 */
function normalizeQuickDeployLines(
  rawText: string,
  defaultPort: number,
  defaultUser: string,
  defaultPassword: string,
): string {
  const port = Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535 ? defaultPort : 22;
  const user = defaultUser.trim() || 'root';
  const pw = defaultPassword;

  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return trimmed;

      // Already CSV or colon format with >= 3 parts
      if (trimmed.includes(',') && !/\s/.test(trimmed.split(',')[0] || '')) return trimmed;
      if (!/\s/.test(trimmed) && trimmed.includes(':') && trimmed.split(':').length >= 3) return trimmed;

      const tokens = trimmed.split(/\s+/);
      if (tokens.length === 1) {
        // Just IP/host (or host:port)
        const hostOnly = tokens[0];
        if (hostOnly.includes(':') && !hostOnly.startsWith('[')) {
          const [h, p] = hostOnly.split(':');
          if (h && /^\d+$/.test(p || '')) {
            return `${h}:${p}:${user}:${pw}`;
          }
        }
        return `${hostOnly}:${port}:${user}:${pw}`;
      }

      if (tokens.length === 2) {
        // `IP password` (if token[1] is not a pure port number)
        if (!/^\d+$/.test(tokens[1])) {
          return `${tokens[0]}:${port}:${user}:${tokens[1]}`;
        }
        // `IP port`
        return `${tokens[0]}:${tokens[1]}:${user}:${pw}`;
      }

      if (tokens.length === 3 && !/^\d+$/.test(tokens[1])) {
        // `IP password alias`
        return `${tokens[0]}:${port}:${user}:${tokens[1]}:${tokens[2]}`;
      }

      return trimmed;
    })
    .join('\n');
}

function generateStrongSharedPassword(length = 20): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%*-_+=';
  const all = upper + lower + digits + symbols;
  const pickChar = (charset: string) => {
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buf);
      return charset[buf[0] % charset.length];
    }
    return charset[Math.floor(Math.random() * charset.length)];
  };
  const chars = [pickChar(upper), pickChar(lower), pickChar(digits), pickChar(symbols)];
  for (let i = chars.length; i < length; i++) chars.push(pickChar(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j =
      typeof globalThis.crypto?.getRandomValues === 'function'
        ? globalThis.crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1)
        : Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

const parseTags = (raw: string) =>
  raw
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);

export const AddNodeDrawer: React.FC<AddNodeDrawerProps> = ({
  open,
  onClose,
  nodes,
  templates,
  defaults,
  initialMode = 'attach',
  preselectedNodeIds,
  activeJobId,
  onJobStarted,
  onRefresh,
  notify,
}) => {
  const [mode, setMode] = useState<'attach' | 'deploy'>(initialMode);

  // ================= Mode 1: Attach Existing =================
  const [urlsText, setUrlsText] = useState('');
  const [attachPassword, setAttachPassword] = useState('');
  const [attachTags, setAttachTags] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchResults, setBatchResults] = useState<BatchUrlResultItem[] | null>(null);
  const [deduplicating, setDeduplicating] = useState(false);

  // Collapsible SSH Tunnel adoption inside Attach mode
  const [sshSectionOpen, setSshSectionOpen] = useState(false);
  const [sshSubTab, setSshSubTab] = useState<'single' | 'bulk'>('single');
  const [sshName, setSshName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState(22);
  const [sshUser, setSshUser] = useState('root');
  const [sshAuthType, setSshAuthType] = useState<AuthType>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [sshUseSudo, setSshUseSudo] = useState(false);
  const [sshSudoPassword, setSshSudoPassword] = useState('');
  const [sshDeployDir, setSshDeployDir] = useState('/opt/artex');
  const [sshArtexPort, setSshArtexPort] = useState(8787);
  const [sshArtexPassword, setSshArtexPassword] = useState('');
  const [sshTags, setSshTags] = useState('');
  const [connectingSsh, setConnectingSsh] = useState(false);

  // Bulk SSH import inside SSH section
  const [sshBulkText, setSshBulkText] = useState('');
  const [sshBulkPreview, setSshBulkPreview] = useState<BulkPreviewState | null>(null);
  const [sshBulkBusy, setSshBulkBusy] = useState(false);

  // ================= Mode 2: Deploy New Server =================
  const [deployTargetKind, setDeployTargetKind] = useState<'quick' | 'existing'>('quick');
  const [quickServersText, setQuickServersText] = useState('');
  const [quickSharedSshPw, setQuickSharedSshPw] = useState('');
  const [quickSshPort, setQuickSshPort] = useState(22);
  const [quickSshUser, setQuickSshUser] = useState('root');
  const [quickImportErrors, setQuickImportErrors] = useState<Array<{ line: number; raw: string; error: string }>>([]);

  const [selectedDeployIds, setSelectedDeployIds] = useState<string[]>([]);
  const [showDeployedNodes, setShowDeployedNodes] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Deploy params (preloaded with optimal defaults from server)
  const [deployMode, setDeployMode] = useState<DeployMode>(
    defaults?.default_deploy_mode === 'source' ? 'source' : 'bundle',
  );
  const [bundles, setBundles] = useState<LocalBundleInfo[]>([]);
  const [bundleFile, setBundleFile] = useState(defaults?.default_bundle_file || '');
  const [runtimeImage, setRuntimeImage] = useState('artex-fleet-runtime:v1');
  const [armorPreset, setArmorPreset] = useState('');
  const [resourceProfile, setResourceProfile] = useState<DeployResourceProfile>('4c8g');
  const [customArtexMemMb, setCustomArtexMemMb] = useState(6963);
  const [customPgMemMb, setCustomPgMemMb] = useState(512);
  const [customWorkers, setCustomWorkers] = useState(6);
  const [uploadingBundle, setUploadingBundle] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const bundleInputRef = useRef<HTMLInputElement | null>(null);

  const [licenseCode, setLicenseCode] = useState('');
  const [showLicenseCode, setShowLicenseCode] = useState(false);
  const [hasSavedLicense, setHasSavedLicense] = useState(false);
  const [savedLicenseHint, setSavedLicenseHint] = useState('');
  const [savingLicense, setSavingLicense] = useState(false);

  const [gitRepo, setGitRepo] = useState(defaults?.git_repo || 'https://github.com/Hinln/ARTEX.git');
  const [gitBranch, setGitBranch] = useState(defaults?.git_branch || 'main');
  const [gitToken, setGitToken] = useState('');
  const [savedCustomGitTok, setSavedCustomGitTok] = useState(false);
  const [deployDir, setDeployDir] = useState('/opt/artex');
  const [bindAddr, setBindAddr] = useState('127.0.0.1');
  const [artexPort, setArtexPort] = useState(8787);
  const [autoInstallDocker, setAutoInstallDocker] = useState(true);
  const [concurrency, setConcurrency] = useState(3);
  const [passwordMode, setPasswordMode] = useState<'auto' | 'shared'>('shared');
  const [sharedPassword, setSharedPassword] = useState(() => generateStrongSharedPassword(20));
  const [showSharedPw, setShowSharedPw] = useState(false);
  const [exposeNginxRandomPath, setExposeNginxRandomPath] = useState(true);
  const [nginxPort, setNginxPort] = useState(80);
  const [nginxPathPrefix, setNginxPathPrefix] = useState('');
  const [llmTemplateIds, setLlmTemplateIds] = useState<string[]>([]);
  const [syncSkills, setSyncSkills] = useState(false);
  const [skillsDir, setSkillsDir] = useState(defaults?.skills_dir || '');

  const [submittingDeploy, setSubmittingDeploy] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<{
    env_preview: string;
    compose_preview: string;
    selinux_overlay: string;
    nginx_preview?: string;
  } | null>(null);

  // Live Deploy Job Stream inside drawer
  const [localJobId, setLocalJobId] = useState<string | null>(null);
  const [liveJob, setLiveJob] = useState<JobRecord | null>(null);
  const [streamReconnectKey, setStreamReconnectKey] = useState(0);
  const [showMonitor, setShowMonitor] = useState(false);
  const [focusedNodeId, setFocusedNodeId] = useState('');
  const [logFilter, setLogFilter] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const logRef = useRef<HTMLPreElement | null>(null);

  const effectiveJobId = localJobId || activeJobId || null;

  // Keep latest nodes in ref so 10s polling never resets drawer selections or monitor state (P0-3 fix)
  const nodesRef = useRef<NodePublic[]>(nodes);
  nodesRef.current = nodes;
  const wasOpenRef = useRef(false);
  const preselectedKey = (preselectedNodeIds || []).join(',');
  const lastPreselectedKeyRef = useRef('');

  // Sync mode & preselected nodes ONLY on open rising edge or explicit preselection change
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      lastPreselectedKeyRef.current = '';
      return;
    }
    const justOpened = !wasOpenRef.current;
    const preselectChanged = preselectedKey !== lastPreselectedKeyRef.current && preselectedKey !== '';
    if (!justOpened && !preselectChanged) return;

    wasOpenRef.current = true;
    lastPreselectedKeyRef.current = preselectedKey;

    setMode(initialMode);
    if (preselectedNodeIds && preselectedNodeIds.length > 0) {
      setSelectedDeployIds(preselectedNodeIds);
      setDeployTargetKind('existing');
      const hasDeployed = nodesRef.current.some(
        (n) => preselectedNodeIds.includes(n.id) && (n.artex_initialized || n.status === 'running'),
      );
      if (hasDeployed) setShowDeployedNodes(true);
      setShowMonitor(false);
    } else if (justOpened && initialMode === 'deploy') {
      setDeployTargetKind('quick');
    }
  }, [open, initialMode, preselectedKey, preselectedNodeIds]);

  // Preselect default working LLM template automatically if available and user hasn't picked
  useEffect(() => {
    if (llmTemplateIds.length === 0 && templates.length > 0) {
      const def = templates.find((t) => t.is_default) || templates[0];
      if (def) setLlmTemplateIds([def.id]);
    }
  }, [templates, llmTemplateIds.length]);

  useEffect(() => {
    if (defaults?.skills_dir && !skillsDir) setSkillsDir(defaults.skills_dir);
  }, [defaults, skillsDir]);

  // Fetch deploy defaults & bundles whenever drawer opens
  useEffect(() => {
    if (!open) return;
    let active = true;
    Promise.all([
      apiFetch<{ settings: FleetSettings }>('/api/settings/fleet'),
      apiFetch<{ bundles: LocalBundleInfo[]; default_bundle_file?: string }>('/api/deploy/bundles'),
    ])
      .then(([res, bRes]) => {
        if (!active) return;
        const s = res.settings;
        setDeployMode(s.custom_deploy_mode === 'source' ? 'source' : s.custom_deploy_mode === 'image' ? 'image' : 'bundle');
        const list = bRes.bundles || [];
        setBundles(list);
        setBundleFile(s.custom_bundle_file || bRes.default_bundle_file || list[0]?.filename || '');
        if (s.custom_git_repo) setGitRepo(s.custom_git_repo);
        if (s.custom_git_branch) setGitBranch(s.custom_git_branch);
        if (
          s.custom_resource_profile === '2c4g' ||
          s.custom_resource_profile === '4c8g' ||
          s.custom_resource_profile === '8c16g' ||
          s.custom_resource_profile === 'unlimited' ||
          s.custom_resource_profile === 'custom'
        ) {
          setResourceProfile(s.custom_resource_profile);
        }
        setSavedCustomGitTok(Boolean(s.has_custom_git_token));
        setHasSavedLicense(Boolean(s.has_artex_license_code));
        setSavedLicenseHint(s.artex_license_code_hint || '');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [open]);

  // Subscribe to deploy job SSE stream (only when in deploy mode, only for deploy jobs, close on terminal state)
  const liveJobFinished = Boolean(liveJob && liveJob.id === effectiveJobId && liveJob.status !== 'running');
  useEffect(() => {
    if (!open || mode !== 'deploy' || !effectiveJobId || liveJobFinished) return;
    let closed = false;
    let closeFn: (() => void) | null = null;
    const closeStream = () => {
      if (closed) return;
      closed = true;
      closeFn?.();
    };
    closeFn = openJobStream(effectiveJobId, (ev) => {
      if (closed) return;
      if (ev.type === 'snapshot' || ev.type === 'job') {
        if (ev.job.kind !== 'deploy') {
          closeStream();
          return;
        }
        setLiveJob(ev.job);
        setFocusedNodeId((cur) => cur || ev.job.nodes?.[0]?.node_id || '');
        if (ev.job.status !== 'running') {
          if (ev.type === 'job') void onRefresh();
          closeStream();
        }
      } else if (ev.type === 'node') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          return {
            ...prev,
            nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)),
          };
        });
      } else if (ev.type === 'log') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          return {
            ...prev,
            nodes: (prev.nodes || []).map((n) =>
              n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
            ),
          };
        });
      }
    });
    return closeStream;
  }, [open, mode, effectiveJobId, liveJobFinished, streamReconnectKey, onRefresh]);

  const undeployedNodes = useMemo(
    () => nodes.filter((n) => !n.artex_initialized && n.status !== 'running'),
    [nodes],
  );
  const deployedNodes = useMemo(
    () => nodes.filter((n) => n.artex_initialized || n.status === 'running'),
    [nodes],
  );
  const visibleDeployNodes = showDeployedNodes ? nodes : undeployedNodes;

  const hasDuplicateHosts = useMemo(() => {
    const seen = new Set<string>();
    for (const n of nodes) {
      const h = (n.host || '').trim().toLowerCase();
      if (!h || h === '127.0.0.1' || h === 'localhost') continue;
      if (seen.has(h)) return true;
      seen.add(h);
    }
    return false;
  }, [nodes]);

  const selectedBundle = useMemo(
    () => bundles.find((b) => b.filename === bundleFile) || null,
    [bundles, bundleFile],
  );
  const availableArmorPresets = selectedBundle?.armor_presets || [];

  const focusedNode = useMemo(
    () => liveJob?.nodes?.find((n) => n.node_id === focusedNodeId) || liveJob?.nodes?.[0] || null,
    [liveJob, focusedNodeId],
  );

  const visibleLog = useMemo(() => {
    const raw = focusedNode?.log_text || '';
    if (!logFilter.trim()) return raw;
    const kw = logFilter.trim().toLowerCase();
    return raw
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [focusedNode?.log_text, logFilter]);

  useEffect(() => {
    if (autoScroll && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [visibleLog, autoScroll]);

  // ================= Attach URL Handlers =================
  const handleBatchConnectUrl = async (dryRun: boolean) => {
    const lines = urlsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    if (lines.length === 0) {
      notify('error', '请至少粘贴一行 ARTEX 访问地址');
      return;
    }
    setBatchRunning(true);
    try {
      // Single plain URL probe shortcut when dryRun & 1 line without alias/pipe
      if (dryRun && lines.length === 1 && !/\s/.test(lines[0]) && !lines[0].includes('|')) {
        const res = await apiFetch<{
          probe: {
            ok: boolean;
            normalized_url: string;
            version: string;
            auth_ok: boolean;
            tasks_count: number;
            error: string;
          };
        }>('/api/nodes/probe-url', {
          method: 'POST',
          body: JSON.stringify({ artex_url: lines[0], artex_password: attachPassword }),
        });
        const p = res.probe;
        setBatchResults([
          {
            raw_url: lines[0],
            normalized_url: p.normalized_url || lines[0],
            ok: p.ok,
            action: p.ok ? 'probed' : 'failed',
            version: p.version || '',
            auth_ok: p.auth_ok,
            tasks_count: p.tasks_count || 0,
            error: p.error || '',
          },
        ]);
        if (p.ok) {
          notify('success', `连通正常 · ${p.normalized_url}${p.version ? ` (${p.version})` : ''}`);
        } else {
          notify('error', p.error || '地址不可达');
        }
        return;
      }

      const res = await apiFetch<{ results: BatchUrlResultItem[] }>('/api/nodes/batch-connect-url', {
        method: 'POST',
        body: JSON.stringify({
          urls_text: urlsText,
          artex_password: attachPassword,
          tags: parseTags(attachTags),
          dry_run: dryRun,
        }),
      });
      const list = res.results || [];
      setBatchResults(list);
      const okCnt = list.filter((r) => r.ok).length;
      const failCnt = list.length - okCnt;
      const mergedCnt = list.filter((r) => r.action === 'merged').length;
      if (dryRun) {
        notify(
          okCnt > 0 ? 'success' : 'error',
          `连通测试完成：成功 ${okCnt} 台${failCnt > 0 ? `，失败 ${failCnt} 台` : ''}`,
        );
      } else {
        notify(
          okCnt > 0 ? 'success' : 'error',
          `接入完成：成功 ${okCnt} 台${mergedCnt > 0 ? `（含合并更新 ${mergedCnt} 台）` : ''}${failCnt > 0 ? `，失败 ${failCnt} 台` : ''}`,
        );
        if (okCnt > 0) {
          await onRefresh();
          if (failCnt === 0) setUrlsText('');
        }
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBatchRunning(false);
    }
  };

  const handleDeduplicateNodes = async () => {
    setDeduplicating(true);
    try {
      const res = await apiFetch<{ removed_ids: string[] }>('/api/nodes/deduplicate', {
        method: 'POST',
      });
      notify(
        'success',
        res.removed_ids.length > 0 ? `已合并去重 ${res.removed_ids.length} 个重复节点` : '当前没有重复节点',
      );
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeduplicating(false);
    }
  };

  // ================= Attach SSH Handlers =================
  const handleConnectSshSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sshHost.trim()) {
      notify('error', '请输入服务器 IP 或域名');
      return;
    }
    setConnectingSsh(true);
    try {
      const created = await apiFetch<{ node: NodePublic }>('/api/nodes', {
        method: 'POST',
        body: JSON.stringify({
          name: sshName.trim() || sshHost.trim(),
          host: sshHost.trim(),
          ssh_port: Number(sshPort) || 22,
          ssh_user: sshUser.trim() || 'root',
          auth_type: sshAuthType,
          ssh_password: sshAuthType === 'password' ? sshPassword : undefined,
          ssh_private_key: sshAuthType === 'key' ? sshPrivateKey : undefined,
          ssh_passphrase: sshAuthType === 'key' ? sshPassphrase : undefined,
          use_sudo: sshUseSudo,
          sudo_password: sshUseSudo && sshSudoPassword ? sshSudoPassword : undefined,
          deploy_dir: sshDeployDir.trim() || '/opt/artex',
          artex_port: Number(sshArtexPort) || 8787,
          access_mode: 'tunnel',
          artex_password: sshArtexPassword || undefined,
          tags: parseTags(sshTags),
        }),
      });
      await apiFetch(`/api/nodes/${created.node.id}/preflight`, { method: 'POST' }).catch(() => undefined);
      await apiFetch('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({ node_ids: [created.node.id] }),
      }).catch(() => undefined);

      setSshName('');
      setSshHost('');
      setSshPassword('');
      setSshPrivateKey('');
      setSshPassphrase('');
      setSshSudoPassword('');
      setSshArtexPassword('');
      setSshTags('');
      notify('success', `已接入 SSH 节点并触发探测：${created.node.name}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingSsh(false);
    }
  };

  const handleSshBulkPreview = async () => {
    if (!sshBulkText.trim()) return;
    setSshBulkBusy(true);
    try {
      const res = await apiFetch<BulkPreviewState>('/api/nodes/bulk-import', {
        method: 'POST',
        body: JSON.stringify({ text: sshBulkText, dry_run: true }),
      });
      setSshBulkPreview(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSshBulkBusy(false);
    }
  };

  const handleSshBulkImport = async () => {
    if (!sshBulkText.trim()) return;
    setSshBulkBusy(true);
    try {
      const res = await apiFetch<{
        created: NodePublic[];
        errors: Array<{ line: number; raw: string; error: string }>;
      }>('/api/nodes/bulk-import', {
        method: 'POST',
        body: JSON.stringify({ text: sshBulkText, dry_run: false }),
      });
      notify('success', `已导入 ${res.created.length} 台 SSH 节点`);
      if (res.errors.length === 0) {
        setSshBulkText('');
        setSshBulkPreview(null);
      } else {
        setSshBulkPreview({ preview: [], errors: res.errors });
      }
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSshBulkBusy(false);
    }
  };

  // ================= Deploy Handlers =================
  const handleUploadBundleFile = async (file: File) => {
    setUploadingBundle(true);
    setUploadPct(0);
    try {
      const res = await apiUploadStreamFile<{ bundle: LocalBundleInfo }>(
        `/api/deploy/bundles/upload?filename=${encodeURIComponent(file.name)}`,
        file,
        (pct) => setUploadPct(pct),
      );
      setBundles((prev) => [res.bundle, ...prev.filter((b) => b.filename !== res.bundle.filename)]);
      setBundleFile(res.bundle.filename);
      notify(
        'success',
        `离线包上传完成：${res.bundle.filename} (${(res.bundle.size_bytes / 1024 / 1024).toFixed(1)} MB)`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingBundle(false);
      setUploadPct(0);
      if (bundleInputRef.current) bundleInputRef.current.value = '';
    }
  };

  const handleSaveDefaultLicense = async (clear = false) => {
    const val = clear ? '' : licenseCode.trim();
    if (!clear && !val) {
      notify('error', '请输入 ARTEX 授权码');
      return;
    }
    setSavingLicense(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({ artex_license_code: val }),
      });
      setHasSavedLicense(Boolean(res.settings.has_artex_license_code));
      setSavedLicenseHint(res.settings.artex_license_code_hint || '');
      setLicenseCode('');
      notify('success', clear ? '已清除默认授权码' : '默认授权码已加密保存');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLicense(false);
    }
  };

  const buildDeployPayload = (targetNodeIds: string[]) => ({
    node_ids: targetNodeIds,
    deploy_mode: deployMode,
    deploy_arch: deployMode === 'bundle' || /hinln\/artex/i.test(gitRepo) ? 'v03_lite' : undefined,
    bundle_file: deployMode === 'bundle' ? bundleFile.trim() || undefined : undefined,
    runtime_image: deployMode === 'bundle' ? runtimeImage.trim() || 'artex-fleet-runtime:v1' : undefined,
    armor_preset: deployMode === 'bundle' && armorPreset.trim() ? armorPreset.trim() : undefined,
    resource_profile: resourceProfile,
    ...(resourceProfile === 'custom'
      ? {
          artex_mem_mb: Number(customArtexMemMb) || 6963,
          postgres_mem_mb: Number(customPgMemMb) || 512,
          artex_workers: Number(customWorkers) || 6,
        }
      : {}),
    artex_license_code: licenseCode.trim() || undefined,
    git_repo: gitRepo,
    git_branch: gitBranch,
    git_token: gitToken || undefined,
    deploy_dir: deployDir,
    artex_bind_addr: bindAddr,
    artex_port: Number(artexPort) || 8787,
    auto_install_docker: autoInstallDocker,
    concurrency,
    password_mode: passwordMode,
    shared_artex_password: passwordMode === 'shared' ? sharedPassword : undefined,
    expose_nginx_random_path: exposeNginxRandomPath,
    nginx_port: Number(nginxPort) || 80,
    nginx_path_prefix: nginxPathPrefix.trim() || undefined,
    llm_template_id: llmTemplateIds[0] || undefined,
    llm_template_ids: llmTemplateIds.length > 0 ? llmTemplateIds : undefined,
    sync_skills: syncSkills,
    skills_dir: skillsDir,
  });

  const handlePreviewDeployConfig = async () => {
    try {
      const res = await apiFetch<NonNullable<typeof previewData>>('/api/deploy/preview', {
        method: 'POST',
        body: JSON.stringify(buildDeployPayload(selectedDeployIds)),
      });
      setPreviewData(res);
      setPreviewOpen(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartDeploy = async () => {
    setQuickImportErrors([]);
    let targetNodeIds: string[] = [];

    setSubmittingDeploy(true);
    try {
      if (deployTargetKind === 'quick') {
        const rawLines = quickServersText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));

        if (rawLines.length === 0) {
          notify('error', '请填写至少一台服务器 IP');
          return;
        }

        // Fast-path for single plain host + separate password input
        if (rawLines.length === 1 && !/[\s,:]/.test(rawLines[0])) {
          const host = rawLines[0];
          const user = quickSshUser.trim() || 'root';
          const created = await apiFetch<{ node: NodePublic }>('/api/nodes', {
            method: 'POST',
            body: JSON.stringify({
              name: host,
              host,
              ssh_port: Number(quickSshPort) || 22,
              ssh_user: user,
              auth_type: 'password',
              ssh_password: quickSharedSshPw,
              use_sudo: user !== 'root',
              sudo_password: user !== 'root' ? quickSharedSshPw : '',
              deploy_dir: deployDir.trim() || '/opt/artex',
              deploy_mode: deployMode,
              deploy_arch: 'v03_lite',
              artex_bind_addr: bindAddr,
              artex_port: Number(artexPort) || 8787,
              access_mode: 'tunnel',
            }),
          });
          targetNodeIds = [created.node.id];
          await onRefresh();
        } else {
          const normalized = normalizeQuickDeployLines(
            quickServersText,
            quickSshPort,
            quickSshUser,
            quickSharedSshPw,
          );
          const importRes = await apiFetch<{
            created: NodePublic[];
            errors: Array<{ line: number; raw: string; error: string }>;
          }>('/api/nodes/bulk-import', {
            method: 'POST',
            body: JSON.stringify({ text: normalized, dry_run: false }),
          });
          const errs = importRes.errors || [];
          setQuickImportErrors(errs);
          targetNodeIds = (importRes.created || []).map((n) => n.id);
          if (targetNodeIds.length === 0) {
            notify('error', '未能解析出有效服务器，请检查输入格式');
            return;
          }
          await onRefresh();
          if (errs.length === 0) {
            setQuickServersText('');
            setQuickSharedSshPw('');
          }
        }
      } else {
        if (selectedDeployIds.length === 0) {
          notify('error', '请至少勾选一台待部署节点');
          return;
        }
        targetNodeIds = selectedDeployIds;
      }

      const deployRes = await apiFetch<{ job: JobRecord }>('/api/jobs/deploy', {
        method: 'POST',
        body: JSON.stringify(buildDeployPayload(targetNodeIds)),
      });
      setLocalJobId(deployRes.job.id);
      setLiveJob(deployRes.job);
      setFocusedNodeId(deployRes.job.nodes?.[0]?.node_id || '');
      setShowMonitor(true);
      onJobStarted?.(deployRes.job.id);
      notify('success', `已启动部署任务（${targetNodeIds.length} 台节点）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingDeploy(false);
    }
  };

  const handleRetryNode = async (jobId: string, nodeId: string) => {
    try {
      const res = await apiFetch<{ job?: JobRecord }>(`/api/jobs/${jobId}/nodes/${nodeId}/retry`, {
        method: 'POST',
      });
      if (res?.job) {
        setLocalJobId(res.job.id);
        setLiveJob(res.job);
        setFocusedNodeId(nodeId);
        onJobStarted?.(res.job.id);
      } else {
        setLiveJob((prev) => (prev && prev.id === jobId ? { ...prev, status: 'running' } : prev));
      }
      setStreamReconnectKey((k) => k + 1);
      notify('success', '已重新启动该节点部署');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleDeployNode = (id: string) => {
    setSelectedDeployIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleLlmTemplate = (id: string) => {
    setLlmTemplateIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const quickLineCount = useMemo(
    () =>
      quickServersText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#')).length,
    [quickServersText],
  );

  const attachLineCount = useMemo(
    () =>
      urlsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#')).length,
    [urlsText],
  );

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title="添加节点"
        subtitle={mode === 'attach' ? '接入已有 ARTEX 节点（支持批量地址与 SSH 隧道）' : '一键在新服务器部署 ARTEX 并自动纳管'}
        maxWidth="max-w-2xl"
        headerExtra={
          effectiveJobId && mode === 'deploy' && (!liveJob || liveJob.kind === 'deploy') ? (
            <button
              type="button"
              onClick={() => setShowMonitor((v) => !v)}
              className={`h-8 min-w-[104px] px-2.5 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
            >
              <Terminal className="w-3.5 h-3.5 text-brand-fg" />
              {showMonitor ? '返回配置' : '查看部署进度'}
            </button>
          ) : undefined
        }
        footer={
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs text-ink-muted truncate tabular-nums">
              {mode === 'attach'
                ? attachLineCount > 0
                  ? `已填写 ${attachLineCount} 条地址`
                  : '粘贴地址后可直接测试或接入'
                : showMonitor && liveJob
                  ? `作业状态：${liveJob.status === 'running' ? '部署执行中' : '已结束'}`
                  : deployTargetKind === 'quick'
                    ? quickLineCount > 0
                      ? `待部署 ${quickLineCount} 台新服务器`
                      : '填写 IP 与密码即可一键部署'
                    : `已选 ${selectedDeployIds.length} 台已有节点`}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {mode === 'attach' ? (
                <>
                  <button
                    type="button"
                    disabled={batchRunning || attachLineCount === 0}
                    onClick={() => void handleBatchConnectUrl(true)}
                    className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                  >
                    {batchRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    连通测试
                  </button>
                  <button
                    type="button"
                    disabled={batchRunning || attachLineCount === 0}
                    onClick={() => void handleBatchConnectUrl(false)}
                    className={`h-9 min-w-[104px] px-4 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                  >
                    {batchRunning && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {batchRunning ? '接入中…' : '一键接入'}
                  </button>
                </>
              ) : showMonitor ? (
                <>
                  <button
                    type="button"
                    onClick={() => setShowMonitor(false)}
                    className={`h-9 min-w-[88px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                  >
                    新建部署
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className={`h-9 min-w-[76px] px-4 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                  >
                    完成
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className={`h-9 min-w-[72px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={
                      submittingDeploy ||
                      (deployTargetKind === 'quick' ? quickLineCount === 0 : selectedDeployIds.length === 0)
                    }
                    onClick={() => void handleStartDeploy()}
                    className={`h-9 min-w-[112px] px-4 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                  >
                    {submittingDeploy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Rocket className="w-3.5 h-3.5" />}
                    {submittingDeploy ? '启动中…' : '开始部署'}
                  </button>
                </>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-5">
          {/* Top Full-Width Apple Segmented Control */}
          <AppleSegmented
            full
            ariaLabel="添加节点方式"
            value={mode}
            onChange={(next) => {
              setMode(next);
              if (next === 'attach') setShowMonitor(false);
            }}
            options={[
              { value: 'attach', label: '接入已有' },
              { value: 'deploy', label: '新机一键部署' },
            ]}
          />

          {/* Scrollable Body */}
          <div className="space-y-5">
            {mode === 'attach' ? (
              <>
                {/* Primary Direct URL Onboarding (Single or Multi-line) */}
                <div className="space-y-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <label className="font-medium text-ink">ARTEX 访问地址（单行或多行批量粘贴）</label>
                    {hasDuplicateHosts && (
                      <button
                        type="button"
                        disabled={deduplicating}
                        onClick={() => void handleDeduplicateNodes()}
                        className="h-7 min-w-[132px] px-2 rounded-md text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition-colors"
                      >
                        {deduplicating && <Loader2 className="w-3 h-3 animate-spin shrink-0" />}
                        <span>{deduplicating ? '合并中…' : '合并同 IP 重复节点'}</span>
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={4}
                    value={urlsText}
                    onChange={(e) => setUrlsText(e.target.value)}
                    placeholder={`支持粘贴单条或多条 URL（同 IP 自动合并更新）\nhttp://203.0.113.10/node-a/\n别名 http://198.51.100.20/node-c/`}
                    className={`${TEXTAREA_CLS} font-mono text-xs`}
                  />

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-ink-muted mb-1">管理员密码</label>
                      <input
                        type="password"
                        value={attachPassword}
                        onChange={(e) => setAttachPassword(e.target.value)}
                        placeholder="统一密码（行末可加 | 密码 覆盖）"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">标签（可选）</label>
                      <input
                        value={attachTags}
                        onChange={(e) => setAttachTags(e.target.value)}
                        placeholder="如：hk, prod"
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>

                  {batchResults && batchResults.length > 0 && (
                    <div className="rounded-xl border border-line overflow-hidden divide-y divide-line">
                      {batchResults.map((r, i) => (
                        <div key={i} className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-subtle/30">
                          <div className="flex items-center gap-2 min-w-0">
                            {r.ok ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                            ) : (
                              <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
                            )}
                            <span className="font-mono text-ink truncate max-w-[300px]">
                              {r.normalized_url || r.raw_url}
                            </span>
                            {r.node && (
                              <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand-fg font-medium shrink-0">
                                {r.node.name}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-[11px] shrink-0">
                            {r.ok ? (
                              <>
                                {r.version && <span className="text-ink-secondary font-mono">{r.version}</span>}
                                <StatusBadge
                                  status="success"
                                  label={
                                    r.action === 'merged'
                                      ? '已合并更新'
                                      : r.action === 'created'
                                        ? '已接入'
                                        : '连通正常'
                                  }
                                />
                              </>
                            ) : (
                              <span className="text-rose-600 dark:text-rose-400">{r.error || '不可达'}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Collapsible SSH Tunnel Adoption */}
                <div className="border border-line rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setSshSectionOpen((v) => !v)}
                    className="w-full px-4 py-3 flex items-center justify-between text-xs font-medium text-ink-secondary hover:text-ink hover:bg-subtle/50 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {sshSectionOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      通过 SSH 隧道纳管已有节点
                    </span>
                    <span className="text-[11px] text-ink-muted">仅监听 127.0.0.1 的内网机器</span>
                  </button>

                  {sshSectionOpen && (
                    <div className="px-4 pb-4 pt-3 border-t border-line space-y-3.5 text-xs bg-subtle/20">
                      <div className="inline-flex p-0.5 rounded-lg bg-subtle border border-line">
                        <button
                          type="button"
                          onClick={() => setSshSubTab('single')}
                          className={`h-7 px-3 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                            sshSubTab === 'single' ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          单台 SSH
                        </button>
                        <button
                          type="button"
                          onClick={() => setSshSubTab('bulk')}
                          className={`h-7 px-3 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                            sshSubTab === 'bulk' ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          批量导入 SSH
                        </button>
                      </div>

                      {sshSubTab === 'single' ? (
                        <form onSubmit={handleConnectSshSingle} className="space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                            <div className="sm:col-span-2">
                              <label className="block text-ink-muted mb-1">服务器 IP / 域名 *</label>
                              <input
                                required
                                value={sshHost}
                                onChange={(e) => setSshHost(e.target.value)}
                                placeholder="192.168.1.10"
                                className={`${INPUT_CLS} font-mono`}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">SSH 端口</label>
                              <input
                                type="number"
                                value={sshPort}
                                onChange={(e) => setSshPort(Number(e.target.value))}
                                className={INPUT_CLS}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">SSH 用户</label>
                              <input
                                value={sshUser}
                                onChange={(e) => setSshUser(e.target.value)}
                                className={INPUT_CLS}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">认证方式</label>
                              <select
                                value={sshAuthType}
                                onChange={(e) => setSshAuthType(e.target.value as AuthType)}
                                className={SELECT_CLS}
                              >
                                <option value="password">密码认证</option>
                                <option value="key">SSH 私钥</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">节点别名</label>
                              <input
                                value={sshName}
                                onChange={(e) => setSshName(e.target.value)}
                                placeholder="留空用 IP"
                                className={INPUT_CLS}
                              />
                            </div>
                          </div>

                          {sshAuthType === 'password' ? (
                            <div>
                              <label className="block text-ink-muted mb-1">SSH 密码</label>
                              <input
                                type="password"
                                value={sshPassword}
                                onChange={(e) => setSshPassword(e.target.value)}
                                className={INPUT_CLS}
                              />
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              <div>
                                <label className="block text-ink-muted mb-1">SSH 私钥内容</label>
                                <textarea
                                  rows={3}
                                  value={sshPrivateKey}
                                  onChange={(e) => setSshPrivateKey(e.target.value)}
                                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                                  className={`${TEXTAREA_CLS} font-mono text-xs`}
                                />
                              </div>
                              <div>
                                <label className="block text-ink-muted mb-1">私钥口令（可选）</label>
                                <input
                                  type="password"
                                  value={sshPassphrase}
                                  onChange={(e) => setSshPassphrase(e.target.value)}
                                  className={INPUT_CLS}
                                />
                              </div>
                            </div>
                          )}

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                            <div>
                              <label className="block text-ink-muted mb-1">部署目录</label>
                              <input
                                value={sshDeployDir}
                                onChange={(e) => setSshDeployDir(e.target.value)}
                                className={`${INPUT_CLS} font-mono`}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">ARTEX 端口</label>
                              <input
                                type="number"
                                value={sshArtexPort}
                                onChange={(e) => setSshArtexPort(Number(e.target.value))}
                                className={INPUT_CLS}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">ARTEX 密码（可选）</label>
                              <input
                                type="password"
                                value={sshArtexPassword}
                                onChange={(e) => setSshArtexPassword(e.target.value)}
                                className={INPUT_CLS}
                              />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
                              <input
                                type="checkbox"
                                checked={sshUseSudo}
                                onChange={(e) => setSshUseSudo(e.target.checked)}
                              />
                              使用 sudo 提权
                            </label>
                            {sshUseSudo && (
                              <input
                                type="password"
                                value={sshSudoPassword}
                                onChange={(e) => setSshSudoPassword(e.target.value)}
                                placeholder="sudo 密码（免密留空）"
                                className="h-8 px-2.5 bg-canvas border border-line rounded-lg text-xs text-ink w-48"
                              />
                            )}
                            <input
                              value={sshTags}
                              onChange={(e) => setSshTags(e.target.value)}
                              placeholder="标签（可选）"
                              className="h-8 px-2.5 bg-canvas border border-line rounded-lg text-xs text-ink w-36"
                            />
                            <button
                              type="submit"
                              disabled={connectingSsh}
                              className={`h-8 min-w-[108px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                            >
                              {connectingSsh && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                              {connectingSsh ? '接入中…' : '接入 SSH 节点'}
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="space-y-3">
                          <textarea
                            rows={4}
                            value={sshBulkText}
                            onChange={(e) => {
                              setSshBulkText(e.target.value);
                              if (sshBulkPreview) setSshBulkPreview(null);
                            }}
                            placeholder={`每行一台，支持 host:port:user:password[:别名[:标签]] 或 CSV\n10.0.0.11:22:root:Pass123!:hk-01:hk,prod`}
                            className={`${TEXTAREA_CLS} font-mono text-xs`}
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={!sshBulkText.trim() || sshBulkBusy}
                              onClick={() => void handleSshBulkPreview()}
                              className={`h-8 min-w-[88px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                            >
                              解析预览
                            </button>
                            <button
                              type="button"
                              disabled={!sshBulkPreview || sshBulkPreview.preview.length === 0 || sshBulkBusy}
                              onClick={() => void handleSshBulkImport()}
                              className={`h-8 min-w-[96px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                            >
                              确认导入
                            </button>
                          </div>
                          {sshBulkPreview && (
                            <div className="space-y-2 border-t border-line pt-2.5">
                              <div className="text-xs text-ink-secondary tabular-nums">
                                有效 <span className="text-emerald-600 dark:text-emerald-400 font-semibold">{sshBulkPreview.preview.length}</span> 台，
                                异常 <span className="text-rose-600 dark:text-rose-400 font-semibold">{sshBulkPreview.errors.length}</span> 行
                              </div>
                              {sshBulkPreview.errors.length > 0 && (
                                <div className="bg-rose-500/10 border border-rose-500/30 rounded-lg p-2.5 text-xs text-rose-600 dark:text-rose-300 space-y-1">
                                  <div className="font-medium">以下行格式有误（为保护密码不回显原始内容）：</div>
                                  {sshBulkPreview.errors.map((err) => (
                                    <div key={err.line} className="break-all">
                                      第 {err.line} 行：{sanitizeImportError(err.error)}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : showMonitor && liveJob ? (
              /* ================= Live Deploy Job Stream View ================= */
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 bg-subtle/60 border border-line rounded-xl px-4 py-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Terminal className="w-4 h-4 text-brand-fg shrink-0" />
                    <span className="text-xs font-semibold text-ink truncate">
                      实时部署进度（{liveJob.succeeded_nodes}/{liveJob.total_nodes} 成功）
                    </span>
                  </div>
                  <StatusBadge status={liveJob.status} />
                </div>

                {liveJob.kind === 'deploy' && (liveJob.nodes || []).some((n) => n.status === 'success') && (
                  <div className="border border-emerald-500/30 bg-emerald-500/5 rounded-xl p-3.5 space-y-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                        已就绪入口（用户名：ARTEX）
                      </span>
                      {localJobId && liveJob.id === localJobId && passwordMode === 'shared' && sharedPassword && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-muted">统一密码：</span>
                          <code className="font-mono text-emerald-600 dark:text-emerald-300">
                            {showSharedPw ? sharedPassword : '••••••••••••••••'}
                          </code>
                          <button
                            type="button"
                            onClick={() => setShowSharedPw((v) => !v)}
                            className="p-1 rounded hover:bg-subtle text-ink-muted hover:text-ink"
                            title={showSharedPw ? '隐藏密码' : '显示密码'}
                          >
                            {showSharedPw ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          </button>
                          <CopyButton text={sharedPassword} label="复制" />
                        </div>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      {(liveJob.nodes || [])
                        .filter((jn) => jn.status === 'success')
                        .map((jn) => {
                          const liveNode = nodes.find((n) => n.id === jn.node_id);
                          const entryUrl = liveNode?.artex_url || '';
                          return (
                            <div
                              key={jn.node_id}
                              className="flex items-center justify-between gap-2 bg-surface border border-line rounded-lg px-3 py-2"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-ink truncate">{jn.node_name}</div>
                                {entryUrl ? (
                                  <a
                                    href={entryUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="font-mono text-brand-fg hover:underline inline-flex items-center gap-1 truncate max-w-[360px]"
                                  >
                                    {entryUrl} <ExternalLink className="w-3 h-3 shrink-0" />
                                  </a>
                                ) : (
                                  <span className="text-ink-muted">已部署，可通过节点列表进入面板</span>
                                )}
                              </div>
                              {entryUrl && <CopyButton text={entryUrl} label="复制地址" />}
                            </div>
                          );
                        })}
                    </div>
                  </div>
                )}

                {/* Per-node Step Cards */}
                <div className="space-y-2">
                  {(liveJob.nodes || []).map((jn) => {
                    const isFocused = focusedNode?.node_id === jn.node_id;
                    return (
                      <div
                        key={jn.node_id}
                        onClick={() => setFocusedNodeId(jn.node_id)}
                        className={`p-3 rounded-xl border cursor-pointer transition-colors ${
                          isFocused
                            ? 'bg-brand-soft/60 border-brand/50'
                            : 'bg-subtle/40 border-line hover:border-line-strong'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink">{jn.node_name}</span>
                          <div className="flex items-center gap-2">
                            {jn.status === 'failed' && liveJob.kind === 'deploy' && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRetryNode(liveJob.id, jn.node_id);
                                }}
                                className="h-6 px-2 text-[11px] bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 rounded-md inline-flex items-center gap-1 hover:bg-amber-500/25 whitespace-nowrap"
                              >
                                <RotateCcw className="w-3 h-3" /> 重试
                              </button>
                            )}
                            <StatusBadge status={jn.status} />
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5 mt-2">
                          {jn.steps.map((s) => (
                            <span
                              key={s.key}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border ${
                                s.status === 'success'
                                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                                  : s.status === 'running'
                                    ? 'bg-brand-soft text-brand-fg border-brand/40'
                                    : s.status === 'failed'
                                      ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30'
                                      : 'bg-surface text-ink-muted border-line'
                              }`}
                            >
                              {s.status === 'running' && <Loader2 className="w-3 h-3 animate-spin" />}
                              {s.status === 'success' && <CheckCircle2 className="w-3 h-3" />}
                              {s.status === 'failed' && <XCircle className="w-3 h-3" />}
                              {s.label}
                            </span>
                          ))}
                        </div>
                        {jn.error && <div className="mt-2 text-xs text-rose-500 break-all">{jn.error}</div>}
                      </div>
                    );
                  })}
                </div>

                {/* Live Terminal Output */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                    <span className="truncate">
                      日志：<strong className="text-ink">{focusedNode?.node_name || '-'}</strong>
                      {focusedNode?.current_step ? ` · ${focusedNode.current_step}` : ''}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <input
                        value={logFilter}
                        onChange={(e) => setLogFilter(e.target.value)}
                        placeholder="过滤日志..."
                        className="h-7 px-2 bg-canvas border border-line rounded-md text-xs text-ink w-32 focus:outline-none focus:border-brand"
                      />
                      <label className="inline-flex items-center gap-1 cursor-pointer whitespace-nowrap">
                        <input
                          type="checkbox"
                          checked={autoScroll}
                          onChange={(e) => setAutoScroll(e.target.checked)}
                        />
                        自动滚底
                      </label>
                      <CopyButton text={visibleLog} label="复制" />
                    </div>
                  </div>
                  <pre
                    ref={logRef}
                    className="h-[300px] bg-terminal border border-line rounded-xl p-3.5 text-xs font-mono text-terminal-ink overflow-y-auto scrollbar-stable whitespace-pre-wrap"
                  >
                    {visibleLog || '等待部署日志输出...'}
                  </pre>
                </div>
              </div>
            ) : (
              /* ================= Mode 2: Deploy New Server Form ================= */
              <div className="space-y-4 text-xs">
                {/* Target Mode Switch: Quick IP+Password vs Existing Undeployed Nodes */}
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex p-0.5 rounded-lg bg-subtle border border-line">
                    <button
                      type="button"
                      onClick={() => setDeployTargetKind('quick')}
                      className={`h-7 px-3 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                        deployTargetKind === 'quick' ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      新服务器 IP + 密码
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeployTargetKind('existing')}
                      className={`h-7 px-3 rounded-md text-xs font-medium whitespace-nowrap tabular-nums transition-colors ${
                        deployTargetKind === 'existing' ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      已有未部署节点 ({undeployedNodes.length})
                    </button>
                  </div>
                </div>

                {deployTargetKind === 'quick' ? (
                  <div className="space-y-3">
                    <div>
                      <label className="block font-medium text-ink mb-1">
                        服务器 IP（单台或多行，支持每行 `IP 密码`） *
                      </label>
                      <textarea
                        rows={4}
                        value={quickServersText}
                        onChange={(e) => {
                          setQuickServersText(e.target.value);
                          if (quickImportErrors.length > 0) setQuickImportErrors([]);
                        }}
                        placeholder={`单台直接填 IP，多台每行一个：\n203.0.113.10\n198.51.100.20 MySshPass123!`}
                        className={`${TEXTAREA_CLS} font-mono text-xs`}
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                      <div className="sm:col-span-2">
                        <label className="block text-ink-muted mb-1">SSH 密码（行内未写时自动套用）</label>
                        <input
                          type="password"
                          value={quickSharedSshPw}
                          onChange={(e) => setQuickSharedSshPw(e.target.value)}
                          placeholder="root 登录密码"
                          className={INPUT_CLS}
                        />
                      </div>
                      <div>
                        <label className="block text-ink-muted mb-1">默认端口</label>
                        <input
                          type="number"
                          value={quickSshPort}
                          onChange={(e) => setQuickSshPort(Number(e.target.value))}
                          className={`${INPUT_CLS} font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-ink-muted mb-1">默认用户</label>
                        <input
                          value={quickSshUser}
                          onChange={(e) => setQuickSshUser(e.target.value)}
                          className={`${INPUT_CLS} font-mono`}
                        />
                      </div>
                    </div>

                    {quickImportErrors.length > 0 && (
                      <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl p-3 text-xs text-rose-600 dark:text-rose-300 space-y-1">
                        <div className="font-medium">以下行格式有误（为保护密码不回显原始内容）：</div>
                        {quickImportErrors.map((err) => (
                          <div key={err.line} className="break-all">
                            第 {err.line} 行：{sanitizeImportError(err.error)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showDeployedNodes}
                          onChange={(e) => setShowDeployedNodes(e.target.checked)}
                        />
                        同时显示已部署节点 ({deployedNodes.length})
                      </label>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => setSelectedDeployIds(visibleDeployNodes.map((n) => n.id))}
                          className="text-brand-fg hover:underline"
                        >
                          全选 ({visibleDeployNodes.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedDeployIds([])}
                          className="text-ink-muted hover:text-ink"
                        >
                          清空
                        </button>
                      </div>
                    </div>

                    <div className="max-h-48 overflow-y-auto border border-line rounded-xl divide-y divide-line">
                      {visibleDeployNodes.length === 0 ? (
                        <div className="py-8 text-center text-ink-muted">暂无未部署节点，可切回「新服务器 IP + 密码」直接录入</div>
                      ) : (
                        visibleDeployNodes.map((n) => {
                          const checked = selectedDeployIds.includes(n.id);
                          return (
                            <label
                              key={n.id}
                              className={`flex items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer transition-colors ${
                                checked ? 'bg-brand-soft/40' : 'hover:bg-subtle/50'
                              }`}
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleDeployNode(n.id)}
                                />
                                <div className="min-w-0">
                                  <div className="font-medium text-ink truncate">{n.name}</div>
                                  <div className="text-[11px] text-ink-muted font-mono truncate">
                                    {n.ssh_user}@{n.host}:{n.ssh_port}
                                  </div>
                                </div>
                              </div>
                              <StatusBadge status={n.status} />
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}

                {/* Optimal Defaults Summary Pill + Inline License Alert if missing */}
                <div className="rounded-xl bg-subtle/60 border border-line px-3.5 py-2.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-secondary">
                    <span className="inline-flex items-center gap-1">
                      <Package className="w-3.5 h-3.5 text-brand-fg" />
                      {deployMode === 'bundle'
                        ? bundleFile || '默认离线包'
                        : deployMode === 'source'
                          ? `源码 (${gitBranch})`
                          : '预装镜像'}
                    </span>
                    <span>· 规格 {resourceProfile}</span>
                    <span>· 自动装 Docker</span>
                    <span>· {exposeNginxRandomPath ? 'Nginx 随机后缀' : `端口 ${artexPort}`}</span>
                    <span className={hasSavedLicense || licenseCode.trim() ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400 font-medium'}>
                      · 授权码{hasSavedLicense ? `已保存(${savedLicenseHint || '加密'})` : licenseCode.trim() ? '本次已填' : '未配置'}
                    </span>
                  </div>

                  {!hasSavedLicense && (
                    <div className="flex items-center gap-2 pt-1.5 border-t border-line/70">
                      <KeyRound className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      <input
                        type={showLicenseCode ? 'text' : 'password'}
                        value={licenseCode}
                        onChange={(e) => setLicenseCode(e.target.value)}
                        placeholder="首次部署请粘贴 ARTEX 授权码"
                        className="flex-1 h-8 px-2.5 bg-canvas border border-line rounded-lg text-xs font-mono text-ink"
                      />
                      <button
                        type="button"
                        disabled={savingLicense || !licenseCode.trim()}
                        onClick={() => void handleSaveDefaultLicense(false)}
                        className={`h-8 min-w-[76px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                      >
                        {savingLicense ? '保存中…' : '保存默认'}
                      </button>
                    </div>
                  )}
                </div>

                {/* Collapsible Advanced Deploy Options */}
                <div className="border border-line rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((v) => !v)}
                    className="w-full px-4 py-3 flex items-center justify-between text-xs font-medium text-ink-secondary hover:text-ink hover:bg-subtle/50 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {advancedOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      高级部署选项
                    </span>
                    <span className="text-[11px] text-ink-muted">离线包 / 规格 / 授权码 / Nginx / 模型与 Skills</span>
                  </button>

                  {advancedOpen && (
                    <div className="px-4 pb-4 pt-3 border-t border-line space-y-4 bg-subtle/20">
                      {/* Deploy Mode + Bundle / Source */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-ink-muted mb-1">部署方式</label>
                          <select
                            value={deployMode}
                            onChange={(e) => setDeployMode(e.target.value as DeployMode)}
                            className={SELECT_CLS}
                          >
                            <option value="bundle">本地离线包（推荐）</option>
                            <option value="source">Git 源码构建</option>
                            <option value="image">预装镜像</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-ink-muted mb-1">资源规格</label>
                          <select
                            value={resourceProfile}
                            onChange={(e) => setResourceProfile(e.target.value as DeployResourceProfile)}
                            className={SELECT_CLS}
                          >
                            <option value="2c4g">轻量 2C / 4G</option>
                            <option value="4c8g">标准 4C / 8G（推荐）</option>
                            <option value="8c16g">高配 8C / 16G</option>
                            <option value="unlimited">不限资源</option>
                            <option value="custom">自定义内存与并发</option>
                          </select>
                        </div>
                      </div>

                      {resourceProfile === 'custom' && (
                        <div className="grid grid-cols-3 gap-2.5">
                          <div>
                            <label className="block text-ink-muted mb-1">ARTEX 内存 (MB)</label>
                            <input
                              type="number"
                              value={customArtexMemMb}
                              onChange={(e) => setCustomArtexMemMb(Number(e.target.value))}
                              className={INPUT_CLS}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">Postgres 内存 (MB)</label>
                            <input
                              type="number"
                              value={customPgMemMb}
                              onChange={(e) => setCustomPgMemMb(Number(e.target.value))}
                              className={INPUT_CLS}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">Worker 并发</label>
                            <input
                              type="number"
                              value={customWorkers}
                              onChange={(e) => setCustomWorkers(Number(e.target.value))}
                              className={INPUT_CLS}
                            />
                          </div>
                        </div>
                      )}

                      {deployMode === 'bundle' && (
                        <div className="space-y-2.5">
                          <div className="flex items-end gap-2">
                            <div className="flex-1 min-w-0">
                              <label className="block text-ink-muted mb-1">离线部署包 (.tar.gz)</label>
                              <select
                                value={bundleFile}
                                onChange={(e) => setBundleFile(e.target.value)}
                                className={`${SELECT_CLS} font-mono`}
                              >
                                {bundles.length === 0 ? (
                                  <option value="">暂无离线包，请右侧上传</option>
                                ) : (
                                  bundles.map((b) => (
                                    <option key={b.filename} value={b.filename}>
                                      {b.filename} (v{b.version} · {(b.size_bytes / 1024 / 1024).toFixed(1)} MB)
                                    </option>
                                  ))
                                )}
                              </select>
                            </div>
                            <input
                              ref={bundleInputRef}
                              type="file"
                              accept=".tar.gz,.tgz"
                              className="hidden"
                              onChange={(e) => {
                                const f = e.target.files?.[0];
                                if (f) void handleUploadBundleFile(f);
                              }}
                            />
                            <button
                              type="button"
                              disabled={uploadingBundle}
                              onClick={() => bundleInputRef.current?.click()}
                              className={`h-9 min-w-[96px] px-3 text-xs inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 tabular-nums ${BTN_SECONDARY}`}
                            >
                              {uploadingBundle ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  {uploadPct}%
                                </>
                              ) : (
                                <>
                                  <Upload className="w-3.5 h-3.5" />
                                  上传新包
                                </>
                              )}
                            </button>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-ink-muted mb-1">运行镜像</label>
                              <input
                                value={runtimeImage}
                                onChange={(e) => setRuntimeImage(e.target.value)}
                                className={`${INPUT_CLS} font-mono`}
                              />
                            </div>
                            {availableArmorPresets.length > 0 && (
                              <div>
                                <label className="block text-ink-muted mb-1">预设模板</label>
                                <select
                                  value={armorPreset}
                                  onChange={(e) => setArmorPreset(e.target.value)}
                                  className={SELECT_CLS}
                                >
                                  <option value="">默认（不指定）</option>
                                  {availableArmorPresets.map((ap) => (
                                    <option key={ap.name} value={ap.name}>
                                      {ap.name} ({ap.chars} 字符)
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {deployMode === 'source' && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                          <div className="sm:col-span-2">
                            <label className="block text-ink-muted mb-1">Git 仓库</label>
                            <input
                              value={gitRepo}
                              onChange={(e) => setGitRepo(e.target.value)}
                              className={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">分支 / Tag</label>
                            <input
                              value={gitBranch}
                              onChange={(e) => setGitBranch(e.target.value)}
                              className={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label className="block text-ink-muted mb-1">
                              私有仓库 Token {savedCustomGitTok ? '（已保存，留空沿用）' : '（可选）'}
                            </label>
                            <input
                              type="password"
                              value={gitToken}
                              onChange={(e) => setGitToken(e.target.value)}
                              placeholder={savedCustomGitTok ? '留空沿用已保存 Token' : 'ghp_...'}
                              className={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                        </div>
                      )}

                      {/* License Code */}
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="text-ink-muted">ARTEX 授权码</label>
                          {hasSavedLicense && (
                            <span className="text-[11px] text-emerald-600 dark:text-emerald-400 inline-flex items-center gap-2">
                              已保存 ({savedLicenseHint || '加密'})
                              <button
                                type="button"
                                onClick={() => void handleSaveDefaultLicense(true)}
                                className="text-rose-500 hover:underline"
                              >
                                清除
                              </button>
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type={showLicenseCode ? 'text' : 'password'}
                            value={licenseCode}
                            onChange={(e) => setLicenseCode(e.target.value)}
                            placeholder={hasSavedLicense ? '留空沿用已保存授权码' : '粘贴 ARTEX-... 授权码'}
                            className={`flex-1 ${INPUT_CLS} font-mono`}
                          />
                          <button
                            type="button"
                            onClick={() => setShowLicenseCode((v) => !v)}
                            className={`w-9 h-9 inline-flex items-center justify-center shrink-0 ${BTN_SECONDARY}`}
                            title={showLicenseCode ? '隐藏' : '显示'}
                          >
                            {showLicenseCode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                          <button
                            type="button"
                            disabled={savingLicense || !licenseCode.trim()}
                            onClick={() => void handleSaveDefaultLicense(false)}
                            className={`h-9 min-w-[78px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                          >
                            存为默认
                          </button>
                        </div>
                      </div>

                      {/* Admin Password & Nginx */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-line/70">
                        <div>
                          <label className="block text-ink-muted mb-1">子面板管理员密码</label>
                          <select
                            value={passwordMode}
                            onChange={(e) => setPasswordMode(e.target.value as 'auto' | 'shared')}
                            className={SELECT_CLS}
                          >
                            <option value="shared">统一强密码（推荐）</option>
                            <option value="auto">每台独立随机生成</option>
                          </select>
                        </div>
                        {passwordMode === 'shared' && (
                          <div>
                            <label className="block text-ink-muted mb-1">统一密码内容</label>
                            <div className="flex items-center gap-1.5">
                              <input
                                type={showSharedPw ? 'text' : 'password'}
                                value={sharedPassword}
                                onChange={(e) => setSharedPassword(e.target.value)}
                                className={`flex-1 ${INPUT_CLS} font-mono`}
                              />
                              <button
                                type="button"
                                onClick={() => setShowSharedPw((v) => !v)}
                                className={`w-9 h-9 inline-flex items-center justify-center shrink-0 ${BTN_SECONDARY}`}
                                title="显示/隐藏"
                              >
                                {showSharedPw ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                              </button>
                              <button
                                type="button"
                                onClick={() => setSharedPassword(generateStrongSharedPassword(20))}
                                className={`w-9 h-9 inline-flex items-center justify-center shrink-0 ${BTN_SECONDARY}`}
                                title="重新随机生成"
                              >
                                <Dices className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Nginx & Directories */}
                      <div className="space-y-2.5 pt-2 border-t border-line/70">
                        <div className="flex flex-wrap items-center gap-4">
                          <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
                            <input
                              type="checkbox"
                              checked={exposeNginxRandomPath}
                              onChange={(e) => setExposeNginxRandomPath(e.target.checked)}
                            />
                            启用 Nginx 随机路径公网反代
                          </label>
                          <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
                            <input
                              type="checkbox"
                              checked={autoInstallDocker}
                              onChange={(e) => setAutoInstallDocker(e.target.checked)}
                            />
                            自动安装 Docker
                          </label>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                          <div>
                            <label className="block text-ink-muted mb-1">部署目录</label>
                            <input
                              value={deployDir}
                              onChange={(e) => setDeployDir(e.target.value)}
                              className={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">监听地址</label>
                            <input
                              value={bindAddr}
                              onChange={(e) => setBindAddr(e.target.value)}
                              className={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">内部端口</label>
                            <input
                              type="number"
                              value={artexPort}
                              onChange={(e) => setArtexPort(Number(e.target.value))}
                              className={INPUT_CLS}
                            />
                          </div>
                          <div>
                            <label className="block text-ink-muted mb-1">并行台数</label>
                            <input
                              type="number"
                              min={1}
                              max={20}
                              value={concurrency}
                              onChange={(e) => setConcurrency(Number(e.target.value) || 3)}
                              className={INPUT_CLS}
                            />
                          </div>
                        </div>

                        {exposeNginxRandomPath && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-ink-muted mb-1">Nginx 端口</label>
                              <input
                                type="number"
                                value={nginxPort}
                                onChange={(e) => setNginxPort(Number(e.target.value))}
                                className={INPUT_CLS}
                              />
                            </div>
                            <div>
                              <label className="block text-ink-muted mb-1">自定义路径后缀（留空随机）</label>
                              <input
                                value={nginxPathPrefix}
                                onChange={(e) => setNginxPathPrefix(e.target.value)}
                                placeholder="留空自动生成随机后缀"
                                className={`${INPUT_CLS} font-mono`}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Working LLM Templates & Skills */}
                      {templates.length > 0 && (
                        <div className="pt-2 border-t border-line/70 space-y-2">
                          <div className="text-ink-muted">部署完成后自动下发工作模型</div>
                          <div className="flex flex-wrap gap-1.5">
                            {templates.map((tpl) => {
                              const active = llmTemplateIds.includes(tpl.id);
                              return (
                                <button
                                  type="button"
                                  key={tpl.id}
                                  onClick={() => toggleLlmTemplate(tpl.id)}
                                  className={`h-7 px-2.5 rounded-lg text-xs border transition-colors whitespace-nowrap ${
                                    active
                                      ? 'bg-brand-soft border-brand/50 text-brand-fg font-medium'
                                      : 'bg-surface border-line text-ink-secondary hover:border-line-strong'
                                  }`}
                                >
                                  {active ? '✓ ' : ''}
                                  {tpl.name}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div className="pt-2 border-t border-line/70 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                          <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer whitespace-nowrap">
                            <input
                              type="checkbox"
                              checked={syncSkills}
                              onChange={(e) => setSyncSkills(e.target.checked)}
                            />
                            同步 Skills
                          </label>
                          {syncSkills && (
                            <input
                              value={skillsDir}
                              onChange={(e) => setSkillsDir(e.target.value)}
                              placeholder="本地 skills 目录路径"
                              className={`flex-1 ${INPUT_CLS} h-8 font-mono`}
                            />
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handlePreviewDeployConfig()}
                          className={`h-8 min-w-[96px] px-3 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                        >
                          预览脱敏配置
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </Drawer>

      {/* Sanitized Deploy Preview Modal */}
      <Modal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="部署配置文件预览（已脱敏）"
        maxWidth="max-w-4xl"
      >
        {previewData && (
          <div className="space-y-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <h4 className="text-xs font-semibold text-ink-secondary">.env</h4>
                <CopyButton text={previewData.env_preview} label="复制 .env" />
              </div>
              <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-emerald-400 overflow-x-auto max-h-56">
                {previewData.env_preview}
              </pre>
            </div>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <h4 className="text-xs font-semibold text-ink-secondary">docker-compose.yml</h4>
                <CopyButton text={previewData.compose_preview} label="复制 Compose" />
              </div>
              <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-sky-300 overflow-x-auto max-h-64">
                {previewData.compose_preview}
              </pre>
            </div>
            {previewData.nginx_preview && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <h4 className="text-xs font-semibold text-ink-secondary">artex-fleet.conf (Nginx)</h4>
                  <CopyButton text={previewData.nginx_preview} label="复制 Nginx" />
                </div>
                <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-amber-300 overflow-x-auto max-h-56">
                  {previewData.nginx_preview}
                </pre>
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
};

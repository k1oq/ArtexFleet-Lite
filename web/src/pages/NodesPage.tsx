import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowUpCircle,
  Download,
  Edit3,
  Ellipsis,
  ExternalLink,
  FolderSync,
  GitBranch,
  HardDrive,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Package,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCw,
  Search,
  Server,
  Square,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch, apiUploadStreamFile, openJobStream, withTokenQuery } from '../api';
import { AddNodeDrawer } from '../components/AddNodeDrawer';
import {
  AppleEmptyState,
  AppleMeter,
  AppleSegmented,
  AppleStatusDot,
  FloatingBatchBar,
  type AppleStatusTone,
} from '../components/AppleKit';
import { ConfirmModal } from '../components/ConfirmModal';
import { CopyButton } from '../components/CopyButton';
import { Drawer } from '../components/Drawer';
import { Modal } from '../components/Modal';
import { NodeDiskHealthPanel } from '../components/NodeDiskHealthPanel';
import { StatusBadge } from '../components/StatusBadge';
import {
  BTN_DESTRUCTIVE,
  BTN_DESTRUCTIVE_QUIET,
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SECONDARY,
  INPUT_CLS,
  SELECT_CLS,
  TEXTAREA_CLS,
} from '../components/ui';
import type {
  AccessMode,
  AuthType,
  BackupRecord,
  ClusterSummary,
  DeployMode,
  FleetSettings,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  LocalBundleInfo,
  NodeDiskHealthItem,
  NodePublic,
} from '../types';

export interface NodesPageProps {
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
  onEnterNodePanel?: (node: NodePublic) => void;
  onOpenConsole: (node: NodePublic) => void;
  onGoDeploy?: (nodeIds: string[]) => void;
  onStartJob?: (jobId: string, navigateToDeploy?: boolean) => void;
  cluster?: ClusterSummary | null;
  backups?: BackupRecord[];
  templates?: LLMTemplatePublic[];
  defaults?: HealthInfo['defaults'] | null;
  activeJobId?: string | null;
  deployJobId?: string | null;
  onJobStarted?: (jobId: string) => void;
  onDeployJobStarted?: (jobId: string) => void;
  openAddModeSignal?: { mode: 'attach' | 'deploy'; seq: number; nodeIds?: string[] } | null;
  onConsumeAddModeSignal?: () => void;
  onAddDrawerClose?: () => void;
}

interface EditNodeFormState {
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  auth_type: AuthType;
  ssh_password: string;
  ssh_private_key: string;
  ssh_passphrase: string;
  use_sudo: boolean;
  sudo_password: string;
  tags: string;
  deploy_dir: string;
  artex_bind_addr: string;
  artex_port: number;
  artex_url: string;
  access_mode: AccessMode;
  artex_password: string;
}

const EMPTY_EDIT_FORM: EditNodeFormState = {
  name: '',
  host: '',
  ssh_port: 22,
  ssh_user: 'root',
  auth_type: 'password',
  ssh_password: '',
  ssh_private_key: '',
  ssh_passphrase: '',
  use_sudo: false,
  sudo_password: '',
  tags: '',
  deploy_dir: '/opt/artex',
  artex_bind_addr: '127.0.0.1',
  artex_port: 8787,
  artex_url: '',
  access_mode: 'tunnel',
  artex_password: '',
};

const DISK_WARN_PCT = 75;

/* ---------- Apple-style local recipes (content layer stays opaque; menus are popovers) ---------- */

/** macOS popover menu: opaque surface, 10px radius, hairline ring, 13px items. */
const MENU_CLS =
  'bg-surface rounded-[10px] p-1 text-[13px] shadow-[0_12px_32px_-10px_rgba(0,0,0,0.28),0_0_0_0.5px_var(--separator)] apple-pop-in';
/** Menu row: 6px inner radius (concentric with the 10px menu), monochrome glyphs. */
const MENU_ITEM_CLS =
  'w-full h-7 px-2.5 rounded-[6px] text-left text-ink hover:bg-fill-3 active:bg-fill-2 flex items-center gap-2.5 whitespace-nowrap transition-colors disabled:opacity-50';
const MENU_ITEM_DANGER_CLS =
  'w-full h-7 px-2.5 rounded-[6px] text-left text-danger hover:bg-danger-soft flex items-center gap-2.5 whitespace-nowrap transition-colors';
const MENU_ICON_CLS = 'w-3.5 h-3.5 text-ink-secondary shrink-0';
const MENU_SEP_CLS = 'my-1 mx-2 apple-hairline-t';

/** Quiet column header (lists-and-tables.md › Desktop): 11.5px, muted, no uppercase. */
const TH_BASE = 'h-9 px-3 text-[11.5px] font-medium text-ink-muted whitespace-nowrap apple-hairline-b';
const TH_CLS = `${TH_BASE} text-left`;

/** Small compact control sizing used across toolbars / rows. */
const CTRL_SM = 'h-8 px-3 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0';

const NODE_STATUS_META: Record<string, { tone: AppleStatusTone; label: string }> = {
  online: { tone: 'ok', label: '在线' },
  running: { tone: 'ok', label: '运行中' },
  success: { tone: 'ok', label: '正常' },
  deploying: { tone: 'busy', label: '部署中' },
  partial: { tone: 'warn', label: '部分成功' },
  paused: { tone: 'warn', label: '已暂停' },
  error: { tone: 'error', label: '异常' },
  failed: { tone: 'error', label: '失败' },
  offline: { tone: 'error', label: '离线' },
  stopped: { tone: 'idle', label: '已停止' },
  pending: { tone: 'idle', label: '等待中' },
  unknown: { tone: 'idle', label: '未探测' },
};

/** Fixed-width status cell: dot + text, never color alone. */
const NodeStatusLabel: React.FC<{ status: string }> = ({ status }) => {
  const meta = NODE_STATUS_META[String(status || '').toLowerCase()] || { tone: 'idle' as AppleStatusTone, label: status || '未探测' };
  return (
    <span className="inline-flex items-center gap-1.5 w-[88px] text-[12px] text-ink-secondary whitespace-nowrap">
      <AppleStatusDot tone={meta.tone} live={meta.tone === 'busy'} />
      <span className="truncate">{meta.label}</span>
    </span>
  );
};

function extractServiceName(c: Record<string, unknown>): string {
  const svc = String(c.Service || '').trim();
  if (svc) return svc;
  const name = String(c.Name || '').trim().replace(/^\/+/, '');
  return name;
}

export const NodesPage: React.FC<NodesPageProps> = ({
  nodes,
  onRefresh,
  notify,
  onEnterNodePanel,
  onOpenConsole,
  onStartJob,
  cluster,
  backups = [],
  templates = [],
  defaults = null,
  deployJobId: propDeployJobId = null,
  onJobStarted,
  onDeployJobStarted,
  openAddModeSignal,
  onConsumeAddModeSignal,
  onAddDrawerClose,
}) => {
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});

  // Disk health silent check
  const [diskHealthMap, setDiskHealthMap] = useState<Record<string, NodeDiskHealthItem>>({});
  const [diskModalOpen, setDiskModalOpen] = useState(false);

  // Add / Deploy Unified Drawer
  const [addDrawerOpen, setAddDrawerOpen] = useState(false);
  const [addDrawerMode, setAddDrawerMode] = useState<'attach' | 'deploy'>('attach');
  const [addDrawerPreselectedIds, setAddDrawerPreselectedIds] = useState<string[]>([]);

  // Top Ops Dropdown Menu
  const [opsMenuOpen, setOpsMenuOpen] = useState(false);
  const opsMenuRef = useRef<HTMLDivElement | null>(null);

  // Row Overflow Dropdown Menu (fixed coordinates so table overflow never clips it)
  const [rowMenuState, setRowMenuState] = useState<{
    node: NodePublic;
    top: number;
    right: number;
  } | null>(null);

  // Edit Node Modal
  const [editOpen, setEditOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodePublic | null>(null);
  const [editForm, setEditForm] = useState<EditNodeFormState>(EMPTY_EDIT_FORM);
  const [savingEdit, setSavingEdit] = useState(false);

  // Detail & Container Logs Drawer
  const [detailNode, setDetailNode] = useState<NodePublic | null>(null);
  const [detailTab, setDetailTab] = useState<'overview' | 'logs'>('overview');
  const [detailContainers, setDetailContainers] = useState<Array<Record<string, unknown>>>([]);
  const [detailContainersError, setDetailContainersError] = useState('');
  const [detailService, setDetailService] = useState('');
  const [detailTail, setDetailTail] = useState(200);
  const [detailLogs, setDetailLogs] = useState('');
  const [detailLogFilter, setDetailLogFilter] = useState('');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailLogsLoading, setDetailLogsLoading] = useState(false);
  const detailReqSeqRef = useRef(0);
  const detailLogsReqSeqRef = useRef(0);

  // Cluster Ops Modals / Drawers (folded from OperationsPage & ConnectArtexPage)
  const [upgradeModalOpen, setUpgradeModalOpen] = useState(false);
  const [upgradeTag, setUpgradeTag] = useState('');
  const [upgradeNodeIds, setUpgradeNodeIds] = useState<string[]>([]);
  const [upgrading, setUpgrading] = useState(false);

  const [skillsModalOpen, setSkillsModalOpen] = useState(false);
  const [skillsDir, setSkillsDir] = useState(defaults?.skills_dir || '');
  const [skillsBusy, setSkillsBusy] = useState(false);

  const [backupsDrawerOpen, setBackupsDrawerOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [deleteBackupTarget, setDeleteBackupTarget] = useState<BackupRecord | null>(null);
  const [deletingBackup, setDeletingBackup] = useState(false);

  // Release Source & Bundles Modal
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceSaving, setSourceSaving] = useState(false);
  const [sourceMode, setSourceMode] = useState<DeployMode>('bundle');
  const [sourceBundles, setSourceBundles] = useState<LocalBundleInfo[]>([]);
  const [sourceBundleFile, setSourceBundleFile] = useState('');
  const [sourceGitRepo, setSourceGitRepo] = useState('');
  const [sourceGitBranch, setSourceGitBranch] = useState('');
  const [sourceGitToken, setSourceGitToken] = useState('');
  const [sourceHasGitTok, setSourceHasGitTok] = useState(false);
  const [sourceLicenseCode, setSourceLicenseCode] = useState('');
  const [sourceHasLicense, setSourceHasLicense] = useState(false);
  const [sourceLicenseHint, setSourceLicenseHint] = useState('');
  const [uploadingSourceBundle, setUploadingSourceBundle] = useState(false);
  const [uploadSourcePct, setUploadSourcePct] = useState(0);
  const sourceBundleInputRef = useRef<HTMLInputElement | null>(null);

  // Uninstall Confirm Modal
  const [uninstallNodeIds, setUninstallNodeIds] = useState<string[] | null>(null);
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const [removeFiles, setRemoveFiles] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);

  // Delete Node Confirm Modal
  const [deleteTarget, setDeleteTarget] = useState<NodePublic | null>(null);
  const [deletingNode, setDeletingNode] = useState(false);

  // Live Batch/Ops Job Progress Modal (strictly isolated from deployJobId!)
  const [opsJob, setOpsJob] = useState<JobRecord | null>(null);
  const [opsJobModalOpen, setOpsJobModalOpen] = useState(false);
  const [localDeployJobId, setLocalDeployJobId] = useState<string | null>(null);
  const [syncingCluster, setSyncingCluster] = useState(false);

  // Sync defaults.skills_dir
  useEffect(() => {
    if (defaults?.skills_dir && !skillsDir) setSkillsDir(defaults.skills_dir);
  }, [defaults, skillsDir]);

  // Handle external openAddModeSignal (#connect / #deploy hash redirects) using component ref against parent's monotonic seq
  const lastOpenAddSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!openAddModeSignal || openAddModeSignal.seq <= lastOpenAddSeqRef.current) return;
    lastOpenAddSeqRef.current = openAddModeSignal.seq;
    setAddDrawerMode(openAddModeSignal.mode);
    setAddDrawerPreselectedIds(openAddModeSignal.nodeIds || []);
    setAddDrawerOpen(true);
    onConsumeAddModeSignal?.();
  }, [openAddModeSignal, onConsumeAddModeSignal]);

  // Silent disk health fetch once on mount (when nodes exist)
  const fetchDiskHealthSilent = useCallback(async () => {
    if (nodes.length === 0) {
      setDiskHealthMap({});
      return;
    }
    try {
      const res = await apiFetch<{ items: NodeDiskHealthItem[] }>('/api/cluster/disk-health');
      const map: Record<string, NodeDiskHealthItem> = {};
      for (const it of res.items || []) {
        map[it.node_id] = it;
      }
      setDiskHealthMap(map);
    } catch {
      // silent background check
    }
  }, [nodes.length]);

  const diskFetchedRef = useRef(false);
  useEffect(() => {
    if (nodes.length > 0 && !diskFetchedRef.current) {
      diskFetchedRef.current = true;
      void fetchDiskHealthSilent();
    }
  }, [nodes.length, fetchDiskHealthSilent]);

  // Close menus on outside click / scroll / Escape
  useEffect(() => {
    if (!opsMenuOpen && !rowMenuState) return;
    const onDown = (e: MouseEvent) => {
      if (opsMenuOpen && opsMenuRef.current && !opsMenuRef.current.contains(e.target as Node)) {
        setOpsMenuOpen(false);
      }
      if (rowMenuState) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest('[data-node-row-menu]')) {
          setRowMenuState(null);
        }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpsMenuOpen(false);
        setRowMenuState(null);
      }
    };
    const onScroll = () => {
      if (rowMenuState) setRowMenuState(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [opsMenuOpen, rowMenuState]);

  // Subscribe to opsJob live SSE stream (close immediately when terminal)
  useEffect(() => {
    if (!opsJob?.id || opsJob.status !== 'running') return;
    let closed = false;
    let closeFn: (() => void) | null = null;
    const closeStream = () => {
      if (closed) return;
      closed = true;
      closeFn?.();
    };
    closeFn = openJobStream(opsJob.id, (ev) => {
      if (closed) return;
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setOpsJob(ev.job);
        if (ev.job.status !== 'running') {
          if (ev.type === 'job') void onRefresh();
          closeStream();
        }
      } else if (ev.type === 'node') {
        setOpsJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)),
              }
            : prev,
        );
      } else if (ev.type === 'log') {
        setOpsJob((prev) =>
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
    return closeStream;
  }, [opsJob?.id, opsJob?.status, onRefresh]);

  // Derived data
  const hotDiskCount = useMemo(() => {
    let count = 0;
    for (const it of Object.values(diskHealthMap)) {
      if (it.ok && (it.disk_used_pct >= DISK_WARN_PCT || it.alert_level !== 'ok')) {
        count += 1;
      }
    }
    return count;
  }, [diskHealthMap]);

  const taskStatsByNode = useMemo(() => {
    const map: Record<string, { running: number; queued: number; total: number }> = {};
    for (const t of cluster?.tasks || []) {
      const nodeId = String(t._node_id || '');
      if (!nodeId) continue;
      if (!map[nodeId]) map[nodeId] = { running: 0, queued: 0, total: 0 };
      map[nodeId].total += 1;
      const st = String(t.status || '').toLowerCase();
      if (st === 'running') map[nodeId].running += 1;
      else if (st === 'queued' || st === 'pending') map[nodeId].queued += 1;
    }
    return map;
  }, [cluster?.tasks]);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) for (const t of n.tags) s.add(t);
    return Array.from(s).sort();
  }, [nodes]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter((n) => {
      if (tagFilter && !n.tags.includes(tagFilter)) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.host.toLowerCase().includes(q) ||
        (n.artex_url || '').toLowerCase().includes(q) ||
        n.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [nodes, search, tagFilter]);

  const selectedIds = useMemo(
    () => filtered.filter((n) => selected[n.id]).map((n) => n.id),
    [filtered, selected],
  );

  const toggleAll = () => {
    if (selectedIds.length === filtered.length && filtered.length > 0) {
      setSelected({});
    } else {
      const next: Record<string, boolean> = {};
      for (const n of filtered) next[n.id] = true;
      setSelected(next);
    }
  };

  // ================= Node Actions =================
  const openAddDrawer = (mode: 'attach' | 'deploy', preIds: string[] = []) => {
    setAddDrawerMode(mode);
    setAddDrawerPreselectedIds(preIds);
    setAddDrawerOpen(true);
  };

  const openEditModal = (n: NodePublic) => {
    setEditingNode(n);
    setEditForm({
      name: n.name,
      host: n.host,
      ssh_port: n.ssh_port,
      ssh_user: n.ssh_user,
      auth_type: n.auth_type,
      ssh_password: '',
      ssh_private_key: '',
      ssh_passphrase: '',
      use_sudo: n.use_sudo,
      sudo_password: '',
      tags: n.tags.join(', '),
      deploy_dir: n.deploy_dir,
      artex_bind_addr: n.artex_bind_addr,
      artex_port: n.artex_port,
      artex_url: n.artex_url || '',
      access_mode: n.access_mode,
      artex_password: '',
    });
    setEditOpen(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingNode) return;
    setSavingEdit(true);
    try {
      const payload: Record<string, unknown> = {
        name: editForm.name.trim() || editForm.host.trim(),
        host: editForm.host.trim(),
        ssh_port: Number(editForm.ssh_port) || 22,
        ssh_user: editForm.ssh_user.trim() || 'root',
        auth_type: editForm.auth_type,
        use_sudo: editForm.use_sudo,
        tags: editForm.tags
          .split(/[,\s]+/)
          .map((t) => t.trim())
          .filter(Boolean),
        deploy_dir: editForm.deploy_dir.trim() || '/opt/artex',
        artex_bind_addr: editForm.artex_bind_addr.trim() || '127.0.0.1',
        artex_port: Number(editForm.artex_port) || 8787,
        access_mode: editForm.access_mode,
        artex_url: editForm.artex_url.trim(),
      };
      if (editForm.ssh_password) payload.ssh_password = editForm.ssh_password;
      if (editForm.ssh_private_key) payload.ssh_private_key = editForm.ssh_private_key;
      if (editForm.ssh_passphrase) payload.ssh_passphrase = editForm.ssh_passphrase;
      if (editForm.sudo_password) payload.sudo_password = editForm.sudo_password;
      if (editForm.artex_password) payload.artex_password = editForm.artex_password;

      await apiFetch(`/api/nodes/${editingNode.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      notify('success', '节点配置已更新');
      setEditOpen(false);
      setEditingNode(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handlePreflightOne = async (node: NodePublic) => {
    try {
      await apiFetch(`/api/nodes/${node.id}/preflight`, { method: 'POST' });
      notify('success', `${node.name} 环境探测完成`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await onRefresh();
    }
  };

  const handleConfirmDeleteNode = async () => {
    if (!deleteTarget) return;
    setDeletingNode(true);
    try {
      await apiFetch(`/api/nodes/${deleteTarget.id}`, { method: 'DELETE' });
      notify('success', `已移除节点 ${deleteTarget.name}`);
      setSelected((prev) => {
        const next = { ...prev };
        delete next[deleteTarget.id];
        return next;
      });
      setDeleteTarget(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingNode(false);
    }
  };

  // ================= Batch & Ops Actions =================
  const triggerOpsJob = (job: JobRecord) => {
    setOpsJob(job);
    setOpsJobModalOpen(true);
    onJobStarted?.(job.id);
    onStartJob?.(job.id, false);
  };

  const openUpgradeModal = () => {
    const initialIds = selectedIds.length > 0 ? selectedIds : nodes.map((n) => n.id);
    setUpgradeNodeIds(initialIds);
    setUpgradeModalOpen(true);
  };

  const handleConfirmUpgrade = async () => {
    if (upgradeNodeIds.length === 0) {
      notify('error', '请至少选择一台要升级的节点');
      return;
    }
    setUpgrading(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/lifecycle', {
        method: 'POST',
        body: JSON.stringify({
          action: 'upgrade',
          node_ids: upgradeNodeIds,
          image_tag: upgradeTag.trim() || undefined,
        }),
      });
      setUpgradeModalOpen(false);
      notify('success', `已发起版本升级任务（${upgradeNodeIds.length} 台）`);
      triggerOpsJob(res.job);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUpgrading(false);
    }
  };

  const runBatchJob = async (
    kind: 'preflight' | 'start' | 'stop' | 'restart',
    targetIds: string[],
  ) => {
    if (targetIds.length === 0) {
      notify('error', '请先选择目标节点');
      return;
    }
    try {
      const url = kind === 'preflight' ? '/api/jobs/preflight' : '/api/jobs/lifecycle';
      const body = kind === 'preflight' ? { node_ids: targetIds } : { action: kind, node_ids: targetIds };
      const res = await apiFetch<{ job: JobRecord }>(url, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const actionLabels: Record<typeof kind, string> = {
        preflight: '环境探测',
        start: '启动',
        stop: '停止',
        restart: '重启',
      };
      notify('success', `已发起${actionLabels[kind]}任务（${targetIds.length} 台）`);
      triggerOpsJob(res.job);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmUninstall = async () => {
    if (!uninstallNodeIds || uninstallNodeIds.length === 0) return;
    setUninstalling(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/lifecycle', {
        method: 'POST',
        body: JSON.stringify({
          action: 'uninstall',
          node_ids: uninstallNodeIds,
          remove_volumes: removeVolumes,
          remove_files: removeFiles,
        }),
      });
      setUninstallNodeIds(null);
      setRemoveVolumes(false);
      setRemoveFiles(false);
      notify('success', `已发起卸载任务（${uninstallNodeIds.length} 台）`);
      triggerOpsJob(res.job);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUninstalling(false);
    }
  };

  const handleSyncClusterNow = async () => {
    if (syncingCluster) return;
    setSyncingCluster(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      notify('success', `已开始同步 ${res.job.total_nodes} 台节点状态`);
      window.setTimeout(() => {
        void onRefresh().finally(() => setSyncingCluster(false));
      }, 2200);
    } catch (err) {
      setSyncingCluster(false);
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncSkills = async () => {
    const targetIds = selectedIds.length > 0 ? selectedIds : nodes.map((n) => n.id);
    if (targetIds.length === 0) {
      notify('error', '暂无可同步节点');
      return;
    }
    setSkillsBusy(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-skills', {
        method: 'POST',
        body: JSON.stringify({ node_ids: targetIds, skills_dir: skillsDir }),
      });
      setSkillsModalOpen(false);
      notify('success', `已发起 Skills 同步（${targetIds.length} 台）`);
      triggerOpsJob(res.job);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSkillsBusy(false);
    }
  };

  const handleCreateBackup = async () => {
    const targetIds = selectedIds.length > 0 ? selectedIds : nodes.map((n) => n.id);
    if (targetIds.length === 0) {
      notify('error', '暂无可备份节点');
      return;
    }
    setBackupBusy(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/backup', {
        method: 'POST',
        body: JSON.stringify({ node_ids: targetIds }),
      });
      notify('success', `已发起数据备份（${targetIds.length} 台）`);
      triggerOpsJob(res.job);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(false);
    }
  };

  const handleConfirmDeleteBackup = async () => {
    if (!deleteBackupTarget) return;
    setDeletingBackup(true);
    try {
      await apiFetch(`/api/backups/${deleteBackupTarget.id}`, { method: 'DELETE' });
      notify('success', '备份已删除');
      setDeleteBackupTarget(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingBackup(false);
    }
  };

  // ================= Release Source & Bundles Modal =================
  const openSourceModal = async () => {
    setSourceModalOpen(true);
    setSourceLoading(true);
    try {
      const [sRes, bRes] = await Promise.all([
        apiFetch<{ settings: FleetSettings }>('/api/settings/fleet'),
        apiFetch<{ bundles: LocalBundleInfo[]; default_bundle_file?: string }>('/api/deploy/bundles'),
      ]);
      const s = sRes.settings;
      setSourceMode(s.custom_deploy_mode === 'source' ? 'source' : 'bundle');
      const list = bRes.bundles || [];
      setSourceBundles(list);
      setSourceBundleFile(s.custom_bundle_file || bRes.default_bundle_file || list[0]?.filename || '');
      setSourceGitRepo(s.custom_git_repo || defaults?.git_repo || '');
      setSourceGitBranch(s.custom_git_branch || defaults?.git_branch || 'main');
      setSourceHasGitTok(Boolean(s.has_custom_git_token));
      setSourceHasLicense(Boolean(s.has_artex_license_code));
      setSourceLicenseHint(s.artex_license_code_hint || '');
      setSourceGitToken('');
      setSourceLicenseCode('');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSourceLoading(false);
    }
  };

  const handleUploadSourceBundle = async (file: File) => {
    setUploadingSourceBundle(true);
    setUploadSourcePct(0);
    try {
      const res = await apiUploadStreamFile<{ bundle: LocalBundleInfo }>(
        `/api/deploy/bundles/upload?filename=${encodeURIComponent(file.name)}`,
        file,
        (pct) => setUploadSourcePct(pct),
      );
      setSourceBundles((prev) => [res.bundle, ...prev.filter((b) => b.filename !== res.bundle.filename)]);
      setSourceBundleFile(res.bundle.filename);
      notify('success', `离线包上传完成：${res.bundle.filename}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingSourceBundle(false);
      setUploadSourcePct(0);
      if (sourceBundleInputRef.current) sourceBundleInputRef.current.value = '';
    }
  };

  const handleSaveSourceSettings = async (overrides?: { clearGitTok?: boolean; clearLicense?: boolean }) => {
    setSourceSaving(true);
    try {
      const payload: Record<string, unknown> = {
        custom_deploy_mode: sourceMode,
        custom_bundle_file: sourceBundleFile.trim(),
        custom_git_repo: sourceGitRepo.trim(),
        custom_git_branch: sourceGitBranch.trim(),
      };
      if (overrides?.clearGitTok) payload.custom_git_token = '';
      else if (sourceGitToken.trim()) payload.custom_git_token = sourceGitToken.trim();

      if (overrides?.clearLicense) payload.artex_license_code = '';
      else if (sourceLicenseCode.trim()) payload.artex_license_code = sourceLicenseCode.trim();

      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setSourceHasGitTok(Boolean(res.settings.has_custom_git_token));
      setSourceHasLicense(Boolean(res.settings.has_artex_license_code));
      setSourceLicenseHint(res.settings.artex_license_code_hint || '');
      setSourceGitToken('');
      setSourceLicenseCode('');
      notify('success', '默认发行源与授权码已保存');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSourceSaving(false);
    }
  };

  // ================= Node Detail & Dynamic Container Logs (Bug #3 + Race Guard Fix) =================
  const closeDetailDrawer = useCallback(() => {
    detailReqSeqRef.current += 1;
    detailLogsReqSeqRef.current += 1;
    setDetailNode(null);
  }, []);

  const fetchContainerLogs = useCallback(async (nodeId: string, svc: string, tail: number) => {
    const reqSeq = ++detailLogsReqSeqRef.current;
    setDetailLogsLoading(true);
    try {
      const res = await apiFetch<{ logs: string }>(
        `/api/nodes/${nodeId}/logs?tail=${tail}${svc ? `&service=${encodeURIComponent(svc)}` : ''}`,
      );
      if (reqSeq !== detailLogsReqSeqRef.current) return;
      setDetailLogs(res.logs || '(无日志输出)');
    } catch (err) {
      if (reqSeq !== detailLogsReqSeqRef.current) return;
      setDetailLogs(`无法读取日志：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (reqSeq === detailLogsReqSeqRef.current) {
        setDetailLogsLoading(false);
      }
    }
  }, []);

  const openDetailDrawer = async (node: NodePublic, initialTab: 'overview' | 'logs' = 'overview') => {
    const reqSeq = ++detailReqSeqRef.current;
    detailLogsReqSeqRef.current += 1;
    setDetailNode(node);
    setDetailTab(initialTab);
    setDetailLogFilter('');
    setDetailLoading(true);
    setDetailContainers([]);
    setDetailContainersError('');
    setDetailLogs('');
    try {
      const cRes = await apiFetch<{ containers: Array<Record<string, unknown>> }>(
        `/api/nodes/${node.id}/containers`,
      );
      if (reqSeq !== detailReqSeqRef.current) return;
      const containers = cRes.containers || [];
      setDetailContainers(containers);

      // Dynamically derive available container services; prefer real `artex-runner` (Bug #3 fix)
      const names = Array.from(new Set(containers.map(extractServiceName).filter(Boolean)));
      const preferred =
        names.find((name) => name === 'artex-runner') ||
        names.find((name) => name.includes('artex-runner')) ||
        names.find((name) => name === 'artex') ||
        names[0] ||
        '';
      setDetailService(preferred);
      setDetailLoading(false);
      await fetchContainerLogs(node.id, preferred, detailTail);
    } catch (err) {
      if (reqSeq !== detailReqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setDetailContainersError(msg || '无法获取容器状态');
      setDetailService('');
      setDetailLoading(false);
      await fetchContainerLogs(node.id, '', detailTail);
    }
  };

  const containerServiceOptions = useMemo(() => {
    const names = Array.from(new Set(detailContainers.map(extractServiceName).filter(Boolean)));
    if (detailService && !names.includes(detailService)) {
      names.unshift(detailService);
    }
    return names;
  }, [detailContainers, detailService]);

  const filteredDetailLogs = useMemo(() => {
    if (!detailLogFilter.trim()) return detailLogs;
    const kw = detailLogFilter.trim().toLowerCase();
    return detailLogs
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [detailLogs, detailLogFilter]);

  const isFiltered = search.trim() !== '' || tagFilter !== '';

  return (
    <div className="space-y-4 pb-24">
      {/* Top Single-Row Toolbar: compact search + tag scope (segmented) — actions on the trailing edge */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索名称 / IP / 标签"
              aria-label="搜索节点"
              className="apple-field h-8 w-60 pl-8 pr-3 text-[13px] placeholder:text-ink-muted focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30"
            />
          </div>

          {allTags.length > 0 &&
            (allTags.length <= 6 ? (
              <AppleSegmented
                size="sm"
                ariaLabel="按标签筛选"
                value={tagFilter}
                onChange={(v) => setTagFilter(v === tagFilter ? '' : v)}
                options={[{ value: '', label: '全部' }, ...allTags.map((t) => ({ value: t, label: t }))]}
              />
            ) : (
              <div className="flex items-center gap-1 flex-wrap" role="group" aria-label="按标签筛选">
                <button
                  type="button"
                  aria-pressed={tagFilter === ''}
                  onClick={() => setTagFilter('')}
                  className={`apple-chip h-7 px-2.5 text-[12px] transition-colors ${
                    tagFilter === '' ? 'bg-brand-soft text-brand-fg' : 'hover:text-ink'
                  }`}
                >
                  全部
                </button>
                {allTags.map((t) => (
                  <button
                    type="button"
                    key={t}
                    aria-pressed={tagFilter === t}
                    onClick={() => setTagFilter(t === tagFilter ? '' : t)}
                    className={`apple-chip h-7 px-2.5 text-[12px] transition-colors ${
                      tagFilter === t ? 'bg-brand-soft text-brand-fg' : 'hover:text-ink'
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            ))}
        </div>

        {/* Right Fixed-Width Actions (Zero Shift) */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setDiskModalOpen(true)}
            className={`min-w-[104px] ${CTRL_SM} tabular-nums ${BTN_SECONDARY}`}
          >
            <HardDrive className={`w-3.5 h-3.5 ${hotDiskCount > 0 ? 'text-warning' : 'text-ink-secondary'}`} />
            <span>磁盘清理</span>
            {hotDiskCount > 0 && (
              <span className="h-[18px] px-1.5 inline-flex items-center rounded-full text-[10.5px] font-semibold bg-warning-soft text-warning">
                {hotDiskCount} 台 ≥{DISK_WARN_PCT}%
              </span>
            )}
          </button>

          {/* Cluster Ops ⋯ Dropdown */}
          <div className="relative shrink-0" ref={opsMenuRef}>
            <button
              type="button"
              aria-label="集群运维菜单"
              title="集群运维与备份"
              onClick={() => setOpsMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={opsMenuOpen}
              className={`w-8 h-8 inline-flex items-center justify-center shrink-0 ${BTN_SECONDARY} ${
                opsMenuOpen ? 'bg-fill-2' : ''
              }`}
            >
              <Ellipsis className="w-4 h-4" />
            </button>

            {opsMenuOpen && (
              <div role="menu" className={`absolute right-0 mt-1.5 w-56 z-40 ${MENU_CLS}`}>
                <button
                  type="button"
                  onClick={() => {
                    setOpsMenuOpen(false);
                    const ids = selectedIds.length > 0 ? selectedIds : nodes.map((n) => n.id);
                    void runBatchJob('preflight', ids);
                  }}
                  className={MENU_ITEM_CLS}
                >
                  <Activity className={MENU_ICON_CLS} />
                  <span>批量环境探测</span>
                </button>
                <button
                  type="button"
                  disabled={syncingCluster}
                  onClick={() => {
                    setOpsMenuOpen(false);
                    void handleSyncClusterNow();
                  }}
                  className={MENU_ITEM_CLS}
                >
                  <RefreshCw className={`${MENU_ICON_CLS} ${syncingCluster ? 'animate-spin' : ''}`} />
                  <span>一键同步集群</span>
                </button>
                <div role="separator" className={MENU_SEP_CLS} />
                <button
                  type="button"
                  onClick={() => {
                    setOpsMenuOpen(false);
                    openUpgradeModal();
                  }}
                  className={MENU_ITEM_CLS}
                >
                  <ArrowUpCircle className={MENU_ICON_CLS} />
                  <span>升级节点版本</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpsMenuOpen(false);
                    setSkillsModalOpen(true);
                  }}
                  className={MENU_ITEM_CLS}
                >
                  <FolderSync className={MENU_ICON_CLS} />
                  <span>Skills 批量同步</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpsMenuOpen(false);
                    setBackupsDrawerOpen(true);
                  }}
                  className={`${MENU_ITEM_CLS} justify-between`}
                >
                  <span className="flex items-center gap-2.5">
                    <Archive className={MENU_ICON_CLS} />
                    <span>数据备份管理</span>
                  </span>
                  {backups.length > 0 && (
                    <span className="text-[11px] text-ink-muted tabular-nums">{backups.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpsMenuOpen(false);
                    void openSourceModal();
                  }}
                  className={MENU_ITEM_CLS}
                >
                  <Package className={MENU_ICON_CLS} />
                  <span>发行源与离线包管理</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => openAddDrawer('attach')}
            className={`min-w-[104px] ${CTRL_SM} ${BTN_PRIMARY}`}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加节点</span>
          </button>
        </div>
      </div>

      {/* Node table — opaque content card, quiet headers, hairline rows, fixed status / action columns (zero shift) */}
      <div className="apple-card overflow-hidden">
        {filtered.length === 0 ? (
          nodes.length === 0 ? (
            <AppleEmptyState
              icon={Server}
              title="尚未接入任何节点"
              description="接入已有服务器，或在新机器上一键部署 ARTEX。"
              action={
                <>
                  <button
                    type="button"
                    onClick={() => openAddDrawer('attach')}
                    className={`min-w-[104px] ${CTRL_SM} ${BTN_PRIMARY}`}
                  >
                    <Plus className="w-3.5 h-3.5" /> 添加节点
                  </button>
                  <button
                    type="button"
                    onClick={() => openAddDrawer('deploy')}
                    className={`min-w-[120px] ${CTRL_SM} ${BTN_SECONDARY}`}
                  >
                    <Rocket className="w-3.5 h-3.5 text-ink-secondary" /> 新机一键部署
                  </button>
                </>
              }
            />
          ) : (
            <AppleEmptyState
              icon={Search}
              compact
              title="没有匹配的节点"
              description={isFiltered ? '试试更换关键字或标签。' : undefined}
              action={
                isFiltered ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      setTagFilter('');
                    }}
                    className={`min-w-[88px] ${CTRL_SM} ${BTN_SECONDARY}`}
                  >
                    清除筛选
                  </button>
                ) : undefined
              }
            />
          )
        ) : (
          <div className="overflow-x-auto">
            <table className="table-fixed w-full min-w-[880px] text-left text-[13px]">
              <thead>
                <tr>
                  <th className={`${TH_CLS} w-11 pl-4 pr-2`}>
                    <input
                      type="checkbox"
                      aria-label="全选节点"
                      checked={filtered.length > 0 && selectedIds.length === filtered.length}
                      onChange={toggleAll}
                      disabled={filtered.length === 0}
                    />
                  </th>
                  <th className={`${TH_CLS} w-[26%]`}>节点</th>
                  <th className={`${TH_CLS} w-[112px]`}>状态</th>
                  <th className={TH_CLS}>系统与资源余量</th>
                  <th className={`${TH_CLS} w-[22%]`}>版本与运行任务</th>
                  <th className={`${TH_BASE} w-[196px] pr-4 text-right`}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y-[0.5px] divide-separator">
                {filtered.map((n) => {
                  const diskItem = diskHealthMap[n.id];
                  const diskPct = diskItem?.ok ? Math.round(diskItem.disk_used_pct) : null;
                  const diskFreeGb =
                    diskItem?.ok && diskItem.disk_avail_bytes > 0
                      ? Number((diskItem.disk_avail_bytes / (1024 * 1024 * 1024)).toFixed(1))
                      : n.os_info?.diskFreeGb ?? null;
                  const isDiskCritical = (diskPct !== null && diskPct >= 90) || (diskFreeGb !== null && diskFreeGb < 5);
                  const isDiskWarn =
                    !isDiskCritical &&
                    ((diskPct !== null && diskPct >= DISK_WARN_PCT) || (diskFreeGb !== null && diskFreeGb < 12));

                  const taskStat = taskStatsByNode[n.id];
                  const memGb = n.os_info?.memTotalMb ? `${Math.round(n.os_info.memTotalMb / 1024)}G` : null;
                  const isDirectNoSsh =
                    n.access_mode === 'direct' && !n.has_ssh_password && !n.has_ssh_private_key;
                  const isRowSelected = Boolean(selected[n.id]);

                  return (
                    <tr
                      key={n.id}
                      aria-selected={isRowSelected}
                      className={`transition-colors ${isRowSelected ? 'bg-brand-soft' : 'hover:bg-fill-3/60'}`}
                    >
                      <td className="py-2.5 pl-4 pr-2 align-middle">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${n.name}`}
                          checked={isRowSelected}
                          onChange={(e) => setSelected((prev) => ({ ...prev, [n.id]: e.target.checked }))}
                        />
                      </td>

                      {/* Col: 节点 */}
                      <td className="py-2.5 px-3 align-middle">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-7 h-7 rounded-[7px] bg-fill-3 grid place-items-center shrink-0">
                            <Server className="w-[15px] h-[15px] text-ink-secondary" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="font-medium text-ink truncate leading-[18px]" title={n.name}>
                              {n.name}
                            </div>
                            <div className="text-[11.5px] text-ink-muted font-mono truncate leading-4">
                              {isDirectNoSsh
                                ? n.artex_url || `${n.host}:${n.artex_port}`
                                : `${n.host}:${n.ssh_port}`}
                            </div>
                            {(n.artex_initialized || n.tags.length > 0) && (
                              <div className="flex flex-wrap items-center gap-1 mt-1">
                                {n.artex_initialized && (
                                  <span className="text-[11px] text-success inline-flex items-center gap-0.5 whitespace-nowrap">
                                    <KeyRound className="w-3 h-3" /> 已初始化
                                  </span>
                                )}
                                {n.tags.map((t) => (
                                  <span key={t} className="apple-chip h-[18px] px-1.5 text-[10.5px]">
                                    {t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* Col: 状态 (fixed width, dot + text) */}
                      <td className="py-2.5 px-3 align-middle">
                        <NodeStatusLabel status={n.status} />
                      </td>

                      {/* Col: 系统与资源余量 */}
                      <td className="py-2.5 px-3 align-middle">
                        <div className="text-[12px] text-ink-secondary truncate">
                          {n.os_info?.prettyName || n.os_info?.id || '未探测系统信息'}
                        </div>
                        <div className="mt-1 flex items-center gap-3 text-[11.5px] text-ink-muted tabular-nums whitespace-nowrap min-w-0">
                          <span className="w-[64px] shrink-0 truncate">
                            {n.os_info?.cpus ? `${n.os_info.cpus}C` : '—'} / {memGb || '—'}
                          </span>
                          <AppleMeter
                            value={diskPct}
                            warnAt={DISK_WARN_PCT}
                            criticalAt={90}
                            width={72}
                            label={diskPct !== null ? `${diskPct}%` : '—'}
                            className="shrink-0"
                          />
                          <span
                            className={`truncate ${
                              isDiskCritical ? 'text-danger font-medium' : isDiskWarn ? 'text-warning font-medium' : ''
                            }`}
                          >
                            磁盘余 {diskFreeGb !== null ? `${diskFreeGb} GB` : '—'}
                          </span>
                        </div>
                      </td>

                      {/* Col: 版本与运行任务 */}
                      <td className="py-2.5 px-3 align-middle">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="font-mono text-[12px] text-ink truncate">
                            {n.artex_version ? (n.artex_version.startsWith('v') ? n.artex_version : `v${n.artex_version}`) : '—'}
                          </span>
                          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-ink-secondary whitespace-nowrap">
                            <AppleStatusDot tone={n.docker_info?.running ? 'ok' : 'idle'} />
                            Docker {n.docker_info?.running ? '运行中' : n.docker_info?.installed ? '未启动' : '—'}
                          </span>
                        </div>
                        <div className="text-[11.5px] text-ink-muted mt-1 tabular-nums whitespace-nowrap">
                          {taskStat ? (
                            <>
                              运行 <span className="text-ink font-medium">{taskStat.running}</span>
                              {taskStat.queued > 0 && (
                                <>
                                  {' · '}排队 <span className="text-brand-fg font-medium">{taskStat.queued}</span>
                                </>
                              )}
                            </>
                          ) : (
                            '运行 0 个任务'
                          )}
                        </div>
                      </td>

                      {/* Col: 操作 (fixed 3-slot width, zero shift) */}
                      <td className="py-2.5 pl-3 pr-4 align-middle text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => (onEnterNodePanel ? onEnterNodePanel(n) : onOpenConsole(n))}
                            className={`w-[84px] h-7 px-2 text-[12px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                          >
                            <ExternalLink className="w-3 h-3 text-ink-secondary shrink-0" />
                            <span>进入面板</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void openDetailDrawer(n, 'overview')}
                            className={`w-[52px] h-7 px-2 text-[12px] inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                          >
                            详情
                          </button>

                          <button
                            type="button"
                            data-node-row-menu
                            aria-label={`${n.name} 更多操作`}
                            aria-haspopup="menu"
                            aria-expanded={rowMenuState?.node.id === n.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (rowMenuState?.node.id === n.id) {
                                setRowMenuState(null);
                                return;
                              }
                              const rect = e.currentTarget.getBoundingClientRect();
                              const menuHeight = 290;
                              const openAbove = window.innerHeight - rect.bottom < menuHeight;
                              setRowMenuState({
                                node: n,
                                top: openAbove ? Math.max(12, rect.top - menuHeight - 6) : rect.bottom + 6,
                                right: Math.max(12, window.innerWidth - rect.right),
                              });
                            }}
                            className={`w-7 h-7 inline-flex items-center justify-center shrink-0 ${BTN_GHOST} ${
                              rowMenuState?.node.id === n.id ? 'bg-fill-2 text-ink' : ''
                            }`}
                          >
                            <Ellipsis className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Fixed-Coordinate Row Overflow Menu (Never clipped by table scroll) */}
      {rowMenuState && (
        <div
          data-node-row-menu
          role="menu"
          style={{ top: rowMenuState.top, right: rowMenuState.right }}
          className={`fixed w-52 z-50 ${MENU_CLS}`}
        >
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              onOpenConsole(target);
            }}
            className={MENU_ITEM_CLS}
          >
            <KeyRound className={MENU_ICON_CLS} />
            <span>控制台与密码</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              void openDetailDrawer(target, 'logs');
            }}
            className={MENU_ITEM_CLS}
          >
            <Terminal className={MENU_ICON_CLS} />
            <span>容器日志</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              void handlePreflightOne(target);
            }}
            className={MENU_ITEM_CLS}
          >
            <Activity className={MENU_ICON_CLS} />
            <span>环境探测</span>
          </button>

          <div role="separator" className={MENU_SEP_CLS} />

          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              void runBatchJob('start', [target.id]);
            }}
            className={MENU_ITEM_CLS}
          >
            <Play className={MENU_ICON_CLS} />
            <span>启动容器</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              void runBatchJob('restart', [target.id]);
            }}
            className={MENU_ITEM_CLS}
          >
            <RotateCw className={MENU_ICON_CLS} />
            <span>重启容器</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              void runBatchJob('stop', [target.id]);
            }}
            className={MENU_ITEM_CLS}
          >
            <Square className={MENU_ICON_CLS} />
            <span>停止容器</span>
          </button>

          <div role="separator" className={MENU_SEP_CLS} />

          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              openAddDrawer('deploy', [target.id]);
            }}
            className={MENU_ITEM_CLS}
          >
            <Rocket className={MENU_ICON_CLS} />
            <span>重装 / 部署</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              openEditModal(target);
            }}
            className={MENU_ITEM_CLS}
          >
            <Edit3 className={MENU_ICON_CLS} />
            <span>编辑配置</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              setUninstallNodeIds([target.id]);
            }}
            className={MENU_ITEM_DANGER_CLS}
          >
            <Square className="w-3.5 h-3.5 shrink-0" />
            <span>卸载 ARTEX</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = rowMenuState.node;
              setRowMenuState(null);
              setDeleteTarget(target);
            }}
            className={MENU_ITEM_DANGER_CLS}
          >
            <Trash2 className="w-3.5 h-3.5 shrink-0" />
            <span>移除节点</span>
          </button>
        </div>
      )}

      {/* Floating Bottom Batch Bar (Liquid Glass capsule — functional layer; borderless controls on glass) */}
      <FloatingBatchBar
        count={selectedIds.length}
        countLabel="台"
        onClear={() => setSelected({})}
      >
        <button
          type="button"
          onClick={() => void runBatchJob('preflight', selectedIds)}
          className={`h-8 min-w-[64px] px-2.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
        >
          <Activity className="w-3.5 h-3.5" /> 探测
        </button>
        <button
          type="button"
          onClick={() => void runBatchJob('start', selectedIds)}
          className={`h-8 min-w-[64px] px-2.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
        >
          <Play className="w-3.5 h-3.5" /> 启动
        </button>
        <button
          type="button"
          onClick={() => void runBatchJob('restart', selectedIds)}
          className={`h-8 min-w-[64px] px-2.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
        >
          <RotateCw className="w-3.5 h-3.5" /> 重启
        </button>
        <button
          type="button"
          onClick={() => void runBatchJob('stop', selectedIds)}
          className={`h-8 min-w-[64px] px-2.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_GHOST}`}
        >
          <Square className="w-3.5 h-3.5" /> 停止
        </button>
        <button
          type="button"
          onClick={() => setUninstallNodeIds(selectedIds)}
          className={`h-8 min-w-[64px] px-2.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_DESTRUCTIVE_QUIET}`}
        >
          <Trash2 className="w-3.5 h-3.5" /> 卸载
        </button>
        <button
          type="button"
          onClick={() => openAddDrawer('deploy', selectedIds)}
          className={`h-8 min-w-[92px] px-3.5 text-[13px] rounded-full inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
        >
          <Rocket className="w-3.5 h-3.5" /> 一键部署
        </button>
      </FloatingBatchBar>

      {/* Subtle Floating Indicator if an Ops Job is running while modal is minimized (opaque pill, no extra glass) */}
      {opsJob && !opsJobModalOpen && (
        <button
          type="button"
          onClick={() => setOpsJobModalOpen(true)}
          className="fixed bottom-6 right-6 z-30 h-9 pl-3 pr-2 rounded-full bg-surface shadow-[0_8px_24px_-8px_rgba(0,0,0,0.25),0_0_0_0.5px_var(--separator)] text-[12.5px] text-ink inline-flex items-center gap-2 hover:bg-fill-3 active:scale-[0.97] transition"
        >
          {opsJob.status === 'running' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg" />
          ) : (
            <Activity className="w-3.5 h-3.5 text-success" />
          )}
          <span className="tabular-nums">
            批量任务：{opsJob.succeeded_nodes}/{opsJob.total_nodes}
          </span>
          <StatusBadge status={opsJob.status} />
        </button>
      )}

      {/* Unified Add / Deploy Node Drawer (strictly bound to deployJobId, never ops activeJobId) */}
      <AddNodeDrawer
        open={addDrawerOpen}
        onClose={() => {
          setAddDrawerOpen(false);
          onAddDrawerClose?.();
        }}
        nodes={nodes}
        templates={templates}
        defaults={defaults}
        initialMode={addDrawerMode}
        preselectedNodeIds={addDrawerPreselectedIds}
        activeJobId={localDeployJobId || propDeployJobId || null}
        onJobStarted={(jobId) => {
          setLocalDeployJobId(jobId);
          onDeployJobStarted?.(jobId);
        }}
        onRefresh={onRefresh}
        notify={notify}
      />

      {/* Node Detail & Container Logs Drawer */}
      <Drawer
        open={Boolean(detailNode)}
        onClose={closeDetailDrawer}
        title={detailNode ? detailNode.name : ''}
        subtitle={
          detailNode
            ? detailNode.artex_url
              ? detailNode.artex_url
              : `${detailNode.ssh_user}@${detailNode.host}:${detailNode.ssh_port} · ${detailNode.deploy_dir}`
            : ''
        }
        maxWidth="max-w-3xl"
        headerExtra={detailNode ? <StatusBadge status={detailNode.status} /> : undefined}
      >
        {detailNode && (
          <div className="space-y-5">
            {/* Segmented Control: 概览 | 容器日志 */}
            <div className="flex items-center justify-between gap-3">
              <AppleSegmented
                ariaLabel="节点详情视图"
                value={detailTab}
                onChange={setDetailTab}
                options={[
                  { value: 'overview', label: '概览' },
                  { value: 'logs', label: '容器日志' },
                ]}
              />

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => (onEnterNodePanel ? onEnterNodePanel(detailNode) : onOpenConsole(detailNode))}
                  className={`min-w-[88px] ${CTRL_SM} ${BTN_SECONDARY}`}
                >
                  <ExternalLink className="w-3.5 h-3.5 text-ink-secondary" /> 进入面板
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = detailNode;
                    setDetailNode(null);
                    openEditModal(target);
                  }}
                  className={`min-w-[64px] ${CTRL_SM} ${BTN_SECONDARY}`}
                >
                  编辑
                </button>
              </div>
            </div>

            {/* Shared Container Fetch Error Banner (visible in BOTH 概览 & 容器日志 tabs) */}
            {detailContainersError && (
              <div className="rounded-[12px] bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning flex items-center justify-between gap-3">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="break-all">获取容器列表失败：{detailContainersError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void openDetailDrawer(detailNode, detailTab)}
                  className={`h-7 min-w-[68px] px-2.5 text-xs inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                >
                  重试
                </button>
              </div>
            )}

            {detailTab === 'overview' ? (
              <div className="space-y-5">
                {detailNode.last_error && (
                  <div className="rounded-[12px] bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger break-all">
                    最近异常：{detailNode.last_error}
                  </div>
                )}

                <div className="apple-inset-group grid grid-cols-2 md:grid-cols-4 gap-px bg-separator text-[12px]">
                  <div className="bg-surface px-3.5 py-3 min-w-0">
                    <div className="text-ink-muted">操作系统</div>
                    <div className="text-ink mt-1 font-medium truncate">
                      {detailNode.os_info?.prettyName || detailNode.os_info?.id || '—'}
                    </div>
                  </div>
                  <div className="bg-surface px-3.5 py-3 min-w-0">
                    <div className="text-ink-muted">CPU / 内存 / 架构</div>
                    <div className="text-ink mt-1 font-medium tabular-nums truncate">
                      {detailNode.os_info?.cpus || '—'}C /{' '}
                      {detailNode.os_info?.memTotalMb ? `${Math.round(detailNode.os_info.memTotalMb / 1024)}G` : '—'} ·{' '}
                      {detailNode.os_info?.arch || '—'}
                    </div>
                  </div>
                  <div className="bg-surface px-3.5 py-3 min-w-0">
                    <div className="text-ink-muted">Docker 引擎</div>
                    <div className="text-ink mt-1 truncate font-medium">
                      {detailNode.docker_info?.version || '—'}
                    </div>
                  </div>
                  <div className="bg-surface px-3.5 py-3 min-w-0">
                    <div className="text-ink-muted">Compose / Buildx</div>
                    <div className="text-ink mt-1 font-medium">
                      {detailNode.docker_info?.composeV2 ? 'Compose ✓' : 'Compose ✗'} ·{' '}
                      {detailNode.docker_info?.buildx ? 'Buildx ✓' : 'Buildx ✗'}
                    </div>
                  </div>
                </div>

                <div>
                  <h4 className="apple-section-header">容器状态</h4>
                  {detailLoading ? (
                    <div className="apple-inset-group py-8 flex items-center justify-center gap-2 text-[12px] text-ink-muted">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      正在获取容器列表…
                    </div>
                  ) : detailContainers.length === 0 ? (
                    <div className="apple-inset-group">
                      <AppleEmptyState
                        compact
                        icon={Package}
                        title="暂未读取到容器信息"
                        description="免 SSH 直连节点不支持 SSH 容器列表。"
                      />
                    </div>
                  ) : (
                    <div className="apple-inset-group">
                      <table className="w-full text-[12px] text-left">
                        <thead>
                          <tr>
                            <th className={TH_CLS}>服务</th>
                            <th className={TH_CLS}>状态</th>
                            <th className={TH_CLS}>健康 / 端口</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y-[0.5px] divide-separator">
                          {detailContainers.map((c, idx) => (
                            <tr key={idx} className="hover:bg-fill-3/60 transition-colors">
                              <td className="h-10 px-3 font-mono text-ink">{extractServiceName(c) || '—'}</td>
                              <td className="h-10 px-3">
                                <StatusBadge
                                  status={String(c.State || 'unknown')}
                                  label={String(c.Status || c.State || '')}
                                />
                              </td>
                              <td className="h-10 px-3 font-mono text-ink-muted">{String(c.Ports || c.Health || '—')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={detailService}
                      onChange={(e) => {
                        const nextSvc = e.target.value;
                        setDetailService(nextSvc);
                        void fetchContainerLogs(detailNode.id, nextSvc, detailTail);
                      }}
                      className="apple-field h-8 px-2.5 text-[12px] font-mono focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30"
                    >
                      <option value="">全部服务</option>
                      {containerServiceOptions.map((svc) => (
                        <option key={svc} value={svc}>
                          {svc}
                        </option>
                      ))}
                    </select>
                    <select
                      value={detailTail}
                      onChange={(e) => {
                        const nextTail = Number(e.target.value) || 200;
                        setDetailTail(nextTail);
                        void fetchContainerLogs(detailNode.id, detailService, nextTail);
                      }}
                      className="apple-field h-8 px-2 text-[12px] tabular-nums focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30"
                    >
                      <option value={100}>100 行</option>
                      <option value={200}>200 行</option>
                      <option value={500}>500 行</option>
                    </select>
                    <input
                      value={detailLogFilter}
                      onChange={(e) => setDetailLogFilter(e.target.value)}
                      placeholder="过滤关键字"
                      aria-label="过滤日志关键字"
                      className="apple-field h-8 px-2.5 text-[12px] placeholder:text-ink-muted w-40 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30"
                    />
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <CopyButton text={filteredDetailLogs} label="复制" />
                    <button
                      type="button"
                      disabled={detailLogsLoading}
                      onClick={() => void fetchContainerLogs(detailNode.id, detailService, detailTail)}
                      className={`min-w-[68px] ${CTRL_SM} px-2.5 ${BTN_SECONDARY}`}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${detailLogsLoading ? 'animate-spin' : ''}`} />
                      刷新
                    </button>
                  </div>
                </div>

                <pre className="apple-console p-3.5 text-[12px] leading-[1.55] h-[58vh] overflow-y-auto scrollbar-stable whitespace-pre-wrap">
                  {detailLogsLoading ? '正在读取容器日志...' : filteredDetailLogs || '(无匹配日志)'}
                </pre>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Edit Node Modal */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title={editingNode ? `编辑节点 · ${editingNode.name}` : '编辑节点'}
        subtitle="凭据本地加密保存，密码留空则保持不变。"
      >
        <form onSubmit={handleSaveEdit} className="space-y-4 text-sm">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">节点名称</label>
              <input
                value={editForm.name}
                onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">服务器 IP / 域名 *</label>
              <input
                required
                value={editForm.host}
                onChange={(e) => setEditForm({ ...editForm, host: e.target.value })}
                className={`${INPUT_CLS} font-mono`}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">SSH 端口</label>
              <input
                type="number"
                value={editForm.ssh_port}
                onChange={(e) => setEditForm({ ...editForm, ssh_port: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">SSH 用户</label>
              <input
                value={editForm.ssh_user}
                onChange={(e) => setEditForm({ ...editForm, ssh_user: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">SSH 认证方式</label>
              <select
                value={editForm.auth_type}
                onChange={(e) => setEditForm({ ...editForm, auth_type: e.target.value as AuthType })}
                className={SELECT_CLS}
              >
                <option value="password">密码认证</option>
                <option value="key">SSH 私钥</option>
              </select>
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">标签（逗号分隔）</label>
              <input
                value={editForm.tags}
                onChange={(e) => setEditForm({ ...editForm, tags: e.target.value })}
                placeholder="prod, hk"
                className={INPUT_CLS}
              />
            </div>
          </div>

          {editForm.auth_type === 'password' ? (
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">SSH 密码（留空保持不变）</label>
              <input
                type="password"
                value={editForm.ssh_password}
                onChange={(e) => setEditForm({ ...editForm, ssh_password: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-[12px] text-ink-muted mb-1">SSH 私钥（留空保持不变）</label>
                <textarea
                  rows={3}
                  value={editForm.ssh_private_key}
                  onChange={(e) => setEditForm({ ...editForm, ssh_private_key: e.target.value })}
                  className={`${TEXTAREA_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-[12px] text-ink-muted mb-1">私钥口令（可选）</label>
                <input
                  type="password"
                  value={editForm.ssh_passphrase}
                  onChange={(e) => setEditForm({ ...editForm, ssh_passphrase: e.target.value })}
                  className={INPUT_CLS}
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={editForm.use_sudo}
                onChange={(e) => setEditForm({ ...editForm, use_sudo: e.target.checked })}
              />
              使用 sudo 提权
            </label>
            {editForm.use_sudo && (
              <input
                type="password"
                value={editForm.sudo_password}
                onChange={(e) => setEditForm({ ...editForm, sudo_password: e.target.value })}
                placeholder="sudo 密码（留空不变）"
                className={`flex-1 min-w-48 ${INPUT_CLS} text-xs`}
              />
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 apple-hairline-t">
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">部署目录</label>
              <input
                value={editForm.deploy_dir}
                onChange={(e) => setEditForm({ ...editForm, deploy_dir: e.target.value })}
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={editForm.artex_port}
                onChange={(e) => setEditForm({ ...editForm, artex_port: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">访问模式</label>
              <select
                value={editForm.access_mode}
                onChange={(e) => setEditForm({ ...editForm, access_mode: e.target.value as AccessMode })}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="tunnel">SSH 隧道</option>
                <option value="direct">直连地址</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">ARTEX 访问地址（可选）</label>
              <input
                value={editForm.artex_url}
                onChange={(e) => setEditForm({ ...editForm, artex_url: e.target.value })}
                placeholder="http://IP/后缀/"
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
            <div>
              <label className="block text-[12px] text-ink-muted mb-1">ARTEX 密码（留空保持不变）</label>
              <input
                type="password"
                value={editForm.artex_password}
                onChange={(e) => setEditForm({ ...editForm, artex_password: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
            <button
              type="button"
              onClick={() => setEditOpen(false)}
              className={`h-9 min-w-[76px] px-4 text-[13px] inline-flex items-center justify-center ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={savingEdit}
              className={`h-9 min-w-[92px] px-4 text-[13px] inline-flex items-center justify-center ${BTN_PRIMARY}`}
            >
              {savingEdit ? '保存中…' : '保存更改'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Disk Cleanup Modal */}
      <Modal
        open={diskModalOpen}
        onClose={() => {
          setDiskModalOpen(false);
          void fetchDiskHealthSilent();
          void onRefresh();
        }}
        title="节点磁盘清理"
        subtitle="查看磁盘占用并清理废弃镜像、未使用数据卷与旧对话缓存。"
        maxWidth="max-w-5xl"
      >
        <NodeDiskHealthPanel
          selectedNodeIds={selectedIds.length > 0 ? selectedIds : undefined}
          notify={notify}
          autoLoad={diskModalOpen}
        />
      </Modal>

      {/* Upgrade Node Version Modal */}
      <Modal
        open={upgradeModalOpen}
        onClose={() => setUpgradeModalOpen(false)}
        title="升级节点版本"
        subtitle="指定目标镜像 Tag（留空沿用当前版本，源码模式自动拉取最新代码）。"
        maxWidth="max-w-lg"
      >
        <div className="space-y-4 text-xs">
          <div>
            <label className="block text-ink-muted mb-1">目标版本 Tag（可选）</label>
            <input
              value={upgradeTag}
              onChange={(e) => setUpgradeTag(e.target.value)}
              placeholder="留空沿用当前；例如 v0.4.2 或 latest"
              className={`${INPUT_CLS} font-mono text-xs`}
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-ink-muted">
              <span>目标节点（已选 {upgradeNodeIds.length}/{nodes.length} 台）</span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setUpgradeNodeIds(nodes.map((n) => n.id))}
                  className="text-brand-fg hover:underline"
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => setUpgradeNodeIds([])}
                  className="hover:text-ink"
                >
                  清空
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto scrollbar-stable p-2 rounded-[12px] bg-fill-3/60">
              {nodes.map((n) => {
                const active = upgradeNodeIds.includes(n.id);
                return (
                  <button
                    type="button"
                    key={n.id}
                    onClick={() =>
                      setUpgradeNodeIds((prev) =>
                        prev.includes(n.id) ? prev.filter((id) => id !== n.id) : [...prev, n.id],
                      )
                    }
                    aria-pressed={active}
                    className={`h-7 px-2.5 rounded-[7px] text-[12px] whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-brand-soft text-brand-fg font-medium shadow-[0_0_0_0.5px_var(--separator)]'
                        : 'bg-surface text-ink-secondary hover:text-ink shadow-[0_0_0_0.5px_var(--separator)]'
                    }`}
                  >
                    {active ? '✓ ' : ''}
                    {n.name}
                  </button>
                );
              })}
              {nodes.length === 0 && <span className="text-ink-muted px-1 py-1">暂无节点</span>}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
            <button
              type="button"
              onClick={() => setUpgradeModalOpen(false)}
              className={`h-9 min-w-[72px] px-3 text-[13px] inline-flex items-center justify-center whitespace-nowrap ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={upgrading || upgradeNodeIds.length === 0}
              onClick={() => void handleConfirmUpgrade()}
              className={`h-9 min-w-[96px] px-4 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${BTN_PRIMARY}`}
            >
              {upgrading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpCircle className="w-3.5 h-3.5" />}
              {upgrading ? '升级中…' : '开始升级'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Skills Sync Modal */}
      <Modal
        open={skillsModalOpen}
        onClose={() => setSkillsModalOpen(false)}
        title="Skills 批量同步"
        subtitle={
          selectedIds.length > 0
            ? `将同步本地 skills/ 目录至已选 ${selectedIds.length} 台节点`
            : `将同步本地 skills/ 目录至全部 ${nodes.length} 台节点`
        }
        maxWidth="max-w-lg"
      >
        <div className="space-y-4 text-xs">
          <div>
            <label className="block text-ink-muted mb-1">本地 Skills 目录路径</label>
            <input
              value={skillsDir}
              onChange={(e) => setSkillsDir(e.target.value)}
              placeholder="/path/to/skills"
              className={`${INPUT_CLS} font-mono text-xs`}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
            <button
              type="button"
              onClick={() => setSkillsModalOpen(false)}
              className={`h-9 min-w-[72px] px-3 text-[13px] inline-flex items-center justify-center ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={skillsBusy}
              onClick={() => void handleSyncSkills()}
              className={`h-9 min-w-[104px] px-4 text-[13px] inline-flex items-center justify-center gap-1.5 ${BTN_PRIMARY}`}
            >
              {skillsBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderSync className="w-3.5 h-3.5" />}
              开始同步
            </button>
          </div>
        </div>
      </Modal>

      {/* Data Backups Drawer */}
      <Drawer
        open={backupsDrawerOpen}
        onClose={() => setBackupsDrawerOpen(false)}
        title="数据备份管理"
        subtitle="备份包含节点数据库、数据目录与密钥文件。"
        maxWidth="max-w-3xl"
        headerExtra={
          <button
            type="button"
            disabled={backupBusy || nodes.length === 0}
            onClick={() => void handleCreateBackup()}
            className={`min-w-[104px] ${CTRL_SM} ${BTN_PRIMARY}`}
          >
            {backupBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <HardDriveDownload className="w-3.5 h-3.5" />}
            {selectedIds.length > 0 ? `备份已选 (${selectedIds.length})` : '立即全量备份'}
          </button>
        }
      >
        <div className="apple-inset-group">
          <table className="w-full text-[12px] text-left">
            <thead>
              <tr>
                <th className={TH_CLS}>节点</th>
                <th className={TH_CLS}>文件名</th>
                <th className={`${TH_BASE} text-right`}>大小</th>
                <th className={TH_CLS}>时间</th>
                <th className={`${TH_BASE} text-right`}>操作</th>
              </tr>
            </thead>
            <tbody className="divide-y-[0.5px] divide-separator">
              {backups.length === 0 ? (
                <tr>
                  <td colSpan={5}>
                    <AppleEmptyState
                      compact
                      icon={Archive}
                      title="暂无备份记录"
                      description="点击右上角按钮创建第一份备份。"
                    />
                  </td>
                </tr>
              ) : (
                backups.map((b) => (
                  <tr key={b.id} className="hover:bg-fill-3/60 transition-colors">
                    <td className="h-11 px-3 font-medium text-ink">{b.node_name}</td>
                    <td className="h-11 px-3 font-mono text-ink-secondary truncate max-w-[200px]" title={b.file_name}>
                      {b.file_name}
                    </td>
                    <td className="h-11 px-3 text-right text-ink-muted tabular-nums whitespace-nowrap">{(b.size_bytes / 1024).toFixed(1)} KB</td>
                    <td className="h-11 px-3 text-ink-muted tabular-nums whitespace-nowrap">{new Date(b.created_at).toLocaleString()}</td>
                    <td className="h-11 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1">
                        <a
                          href={withTokenQuery(`/api/backups/${b.id}/download`)}
                          className="h-7 px-2 rounded-[7px] text-[12px] inline-flex items-center gap-1 text-brand-fg hover:bg-brand-soft active:scale-[0.97] transition focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30"
                        >
                          <Download className="w-3.5 h-3.5" /> 下载
                        </a>
                        <button
                          type="button"
                          onClick={() => setDeleteBackupTarget(b)}
                          className={`h-7 px-2 text-[12px] inline-flex items-center ${BTN_DESTRUCTIVE_QUIET}`}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Drawer>

      {/* Release Source & Offline Bundles Modal */}
      <Modal
        open={sourceModalOpen}
        onClose={() => setSourceModalOpen(false)}
        title="发行源与离线包管理"
        subtitle="配置新机一键部署时默认使用的离线包、Git 源码源与授权码。"
        maxWidth="max-w-xl"
      >
        {sourceLoading ? (
          <div className="py-10 flex items-center justify-center gap-2 text-[12px] text-ink-muted">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            加载配置中…
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <AppleSegmented
              ariaLabel="发行源类型"
              value={sourceMode}
              onChange={setSourceMode}
              options={[
                { value: 'bundle' as DeployMode, label: '本地离线包', icon: Package },
                { value: 'source' as DeployMode, label: 'Git 仓库源码', icon: GitBranch },
              ]}
            />

            {sourceMode === 'bundle' ? (
              <div className="flex items-end gap-2">
                <div className="flex-1 min-w-0">
                  <label className="block text-ink-muted mb-1">默认离线包 (.tar.gz)</label>
                  <select
                    value={sourceBundleFile}
                    onChange={(e) => setSourceBundleFile(e.target.value)}
                    className={`${SELECT_CLS} font-mono text-xs`}
                  >
                    {sourceBundles.length === 0 ? (
                      <option value="">暂无离线包，请右侧上传</option>
                    ) : (
                      sourceBundles.map((b) => (
                        <option key={b.filename} value={b.filename}>
                          {b.filename} (v{b.version} · {(b.size_bytes / 1024 / 1024).toFixed(1)} MB)
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <input
                  ref={sourceBundleInputRef}
                  type="file"
                  accept=".tar.gz,.tgz"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadSourceBundle(f);
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingSourceBundle}
                  onClick={() => sourceBundleInputRef.current?.click()}
                  className={`h-9 min-w-[92px] px-3 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 tabular-nums ${BTN_SECONDARY}`}
                >
                  {uploadingSourceBundle ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      {uploadSourcePct}%
                    </>
                  ) : (
                    <>
                      <Upload className="w-3.5 h-3.5" />
                      上传包
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-ink-muted mb-1">Git 仓库地址</label>
                  <input
                    value={sourceGitRepo}
                    onChange={(e) => setSourceGitRepo(e.target.value)}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">分支 / Tag</label>
                  <input
                    value={sourceGitBranch}
                    onChange={(e) => setSourceGitBranch(e.target.value)}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div className="sm:col-span-3">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-ink-muted">私有仓库 Token</label>
                    {sourceHasGitTok && (
                      <span className="text-[11.5px] text-success inline-flex items-center gap-2">
                        已保存
                        <button
                          type="button"
                          onClick={() => void handleSaveSourceSettings({ clearGitTok: true })}
                          className="text-danger hover:underline"
                        >
                          清除
                        </button>
                      </span>
                    )}
                  </div>
                  <input
                    type="password"
                    value={sourceGitToken}
                    onChange={(e) => setSourceGitToken(e.target.value)}
                    placeholder={sourceHasGitTok ? '留空沿用已保存 Token' : 'ghp_...（公开仓库留空）'}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
              </div>
            )}

            <div className="pt-3 apple-hairline-t">
              <div className="flex items-center justify-between mb-1">
                <label className="text-ink-muted">默认授权码（加密保存）</label>
                {sourceHasLicense && (
                  <span className="text-[11.5px] text-success inline-flex items-center gap-2">
                    已保存 ({sourceLicenseHint || '加密'})
                    <button
                      type="button"
                      onClick={() => void handleSaveSourceSettings({ clearLicense: true })}
                      className="text-danger hover:underline"
                    >
                      清除
                    </button>
                  </span>
                )}
              </div>
              <input
                type="password"
                value={sourceLicenseCode}
                onChange={(e) => setSourceLicenseCode(e.target.value)}
                placeholder={sourceHasLicense ? '留空沿用已保存授权码' : '粘贴 ARTEX-... 授权码'}
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>

            <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
              <button
                type="button"
                onClick={() => setSourceModalOpen(false)}
                className={`h-9 min-w-[72px] px-3 text-[13px] inline-flex items-center justify-center ${BTN_SECONDARY}`}
              >
                关闭
              </button>
              <button
                type="button"
                disabled={sourceSaving}
                onClick={() => void handleSaveSourceSettings()}
                className={`h-9 min-w-[92px] px-4 text-[13px] inline-flex items-center justify-center ${BTN_PRIMARY}`}
              >
                {sourceSaving ? '保存中…' : '保存配置'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Live Ops Job Progress Modal */}
      <Modal
        open={Boolean(opsJob && opsJobModalOpen)}
        onClose={() => setOpsJobModalOpen(false)}
        title={opsJob ? `批量任务执行进度（${opsJob.succeeded_nodes}/${opsJob.total_nodes}）` : '批量任务'}
        maxWidth="max-w-3xl"
      >
        {opsJob && (
          <div className="space-y-4">
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-ink-muted font-mono">类型：{opsJob.kind}</span>
              <StatusBadge status={opsJob.status} />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-[60vh] overflow-y-auto scrollbar-stable pr-1">
              {(opsJob.nodes || []).map((jn) => (
                <div key={jn.node_id} className="apple-inset-group p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-ink truncate">{jn.node_name}</span>
                    <StatusBadge status={jn.status} />
                  </div>
                  {jn.error && <div className="text-[12px] text-danger break-all">{jn.error}</div>}
                  <pre className="apple-console rounded-[9px] p-2.5 text-[11px] leading-[1.5] max-h-40 overflow-y-auto whitespace-pre-wrap">
                    {jn.log_text || '执行中...'}
                  </pre>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
              {opsJob.status !== 'running' && (
                <button
                  type="button"
                  onClick={() => {
                    setOpsJob(null);
                    setOpsJobModalOpen(false);
                  }}
                  className={`h-8 min-w-[76px] px-3 text-[13px] inline-flex items-center justify-center ${BTN_SECONDARY}`}
                >
                  清除记录
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpsJobModalOpen(false)}
                className={`h-8 min-w-[76px] px-3 text-[13px] inline-flex items-center justify-center ${BTN_PRIMARY}`}
              >
                {opsJob.status === 'running' ? '后台运行' : '关闭'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Uninstall ARTEX Confirm Modal (Preserves explicit volume/dir guards) */}
      <Modal
        open={Boolean(uninstallNodeIds)}
        onClose={() => setUninstallNodeIds(null)}
        title="确认卸载 ARTEX"
        subtitle={
          uninstallNodeIds
            ? `将停止并移除所选 ${uninstallNodeIds.length} 台服务器上的 ARTEX 容器。`
            : ''
        }
        maxWidth="max-w-md"
      >
        <div className="space-y-4 text-sm">
          <label className="flex items-start gap-2 text-xs text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={removeVolumes}
              onChange={(e) => setRemoveVolumes(e.target.checked)}
            />
            <span>
              同时清理 Docker 数据卷（<code className="text-danger">pgdata</code> 数据库将被清空）
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={removeFiles}
              onChange={(e) => setRemoveFiles(e.target.checked)}
            />
            <span>
              同时删除部署目录（含 <code className="text-danger">data/</code>、<code className="text-danger">keys/</code>、<code className="text-danger">.env</code>）
            </span>
          </label>
          <div className="flex justify-end gap-2 pt-3 apple-hairline-t">
            <button
              type="button"
              disabled={uninstalling}
              onClick={() => setUninstallNodeIds(null)}
              className={`h-9 min-w-[72px] px-4 text-[13px] inline-flex items-center justify-center ${BTN_SECONDARY}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={uninstalling}
              onClick={() => void handleConfirmUninstall()}
              className={`h-9 min-w-[96px] px-4 text-[13px] inline-flex items-center justify-center ${BTN_DESTRUCTIVE}`}
            >
              {uninstalling ? '执行中…' : '确认卸载'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Remove Node Confirm Modal */}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDeleteNode()}
        title="移除节点"
        message={
          deleteTarget
            ? `确认从控制台移除节点 "${deleteTarget.name}" (${deleteTarget.host})？不会卸载目标机上的容器。`
            : ''
        }
        confirmLabel="确认移除"
        busy={deletingNode}
      />

      {/* Delete Backup Confirm Modal */}
      <ConfirmModal
        open={Boolean(deleteBackupTarget)}
        onClose={() => setDeleteBackupTarget(null)}
        onConfirm={() => void handleConfirmDeleteBackup()}
        title="删除本地备份"
        message={
          deleteBackupTarget
            ? `确定删除备份文件 "${deleteBackupTarget.file_name}"？删除后不可恢复。`
            : ''
        }
        confirmLabel="确认删除"
        busy={deletingBackup}
      />
    </div>
  );
};

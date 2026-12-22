import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  ExternalLink,
  KeyRound,
  Lock,
  MessageSquare,
  Moon,
  Network,
  PanelLeft,
  Search,
  Send,
  Server,
  Settings,
  Sun,
  Unplug,
  X,
} from 'lucide-react';
import { apiFetch, getPanelToken, onUnauthorized, readApiCache, setPanelToken } from './api';
import { ApprovalDrawer } from './components/ApprovalDrawer';
import { CommandPalette } from './components/CommandPalette';
import { CopyButton } from './components/CopyButton';
import { Drawer } from './components/Drawer';
import {
  DEFAULT_ENABLED_MODULES,
  FleetSettingsModal,
  type SettingsCategory,
} from './components/FleetSettingsModal';
import { Modal } from './components/Modal';
import { NodeConsoleWorkspace } from './components/NodeConsoleWorkspace';
import { AppleEmptyState, AppleKbd, AppleToolbarPill } from './components/AppleKit';
import { BTN_DESTRUCTIVE_QUIET, BTN_PRIMARY, BTN_SECONDARY, BTN_TINTED, INPUT_CLS } from './components/ui';
import { AgentSessionsPage } from './pages/AgentSessionsPage';
import { DispatchPage } from './pages/DispatchPage';
import { ModelsWorkspacePage, type ModelsWorkspaceTab } from './pages/ModelsWorkspacePage';
import { NodesPage } from './pages/NodesPage';
import type {
  BackupRecord,
  ClusterSummary,
  FleetSettings,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  NavTab,
  NodePublic,
  SsoSessionInfo,
  TaskTemplateRecord,
  TunnelInfo,
} from './types';

type PrimaryView = 'sessions' | 'dispatch' | 'nodes' | 'llm';

const VALID_TABS: NavTab[] = [
  'dashboard',
  'connect',
  'nodes',
  'deploy',
  'llm',
  'probe',
  'ops',
  'templates',
  'kb',
  'dispatch',
  'sessions',
  'reports',
  'command',
  'cluster',
  'logs',
];

const VIEW_TITLES: Record<PrimaryView, string> = {
  sessions: '会话',
  dispatch: '派发',
  nodes: '节点',
  llm: '模型',
};

const PRIMARY_NAV: Array<{ id: PrimaryView; label: string; icon: React.FC<{ className?: string }> }> = [
  { id: 'sessions', label: '会话', icon: MessageSquare },
  { id: 'dispatch', label: '派发', icon: Send },
  { id: 'nodes', label: '节点', icon: Server },
];

function parseHashTab(): NavTab {
  const raw = window.location.hash.replace(/^#\/?/, '') as NavTab;
  return VALID_TABS.includes(raw) ? raw : 'sessions';
}

function mapTabToView(tab: NavTab): PrimaryView {
  switch (tab) {
    case 'dispatch':
    case 'templates':
      return 'dispatch';
    case 'nodes':
    case 'connect':
    case 'deploy':
    case 'ops':
      return 'nodes';
    case 'llm':
    case 'probe':
      return 'llm';
    default:
      return 'sessions';
  }
}

export const App: React.FC = () => {
  const initialHashTab = parseHashTab();
  const [view, setView] = useState<PrimaryView>(() => mapTabToView(initialHashTab));
  const [visitedViews, setVisitedViews] = useState<Set<PrimaryView>>(() => new Set([mapTabToView(initialHashTab)]));
  const [dispatchSubTab, setDispatchSubTab] = useState<'queue' | 'task'>('queue');
  const templateSignalSeqRef = useRef(initialHashTab === 'templates' ? 1 : 0);
  const [openTemplatesSignal, setOpenTemplatesSignal] = useState<number>(() => templateSignalSeqRef.current);
  const [modelsTab, setModelsTab] = useState<ModelsWorkspaceTab>(() =>
    initialHashTab === 'probe' ? 'probe' : 'work',
  );
  const [modelsTabSignal, setModelsTabSignal] = useState(0);
  const nodesAddSeqRef = useRef(
    initialHashTab === 'connect' || initialHashTab === 'deploy' ? 1 : 0,
  );
  const [nodesAddSignal, setNodesAddSignal] = useState<{
    mode: 'attach' | 'deploy';
    seq: number;
    nodeIds?: string[];
  } | null>(() => {
    if (initialHashTab === 'connect') return { mode: 'attach', seq: 1 };
    if (initialHashTab === 'deploy') return { mode: 'deploy', seq: 1 };
    return null;
  });

  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    localStorage.getItem('artex_fleet_theme') === 'dark' ? 'dark' : 'light',
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem('artex_fleet_sidebar_collapsed') === '1',
  );
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false,
  );
  const effectiveCollapsed = sidebarCollapsed || isMobileViewport;

  const [health, setHealth] = useState<HealthInfo | null>(() => readApiCache<HealthInfo>('/api/health'));
  const [nodes, setNodes] = useState<NodePublic[]>(() => readApiCache<{ nodes: NodePublic[] }>('/api/nodes')?.nodes ?? []);
  const [jobs, setJobs] = useState<JobRecord[]>(() => readApiCache<{ jobs: JobRecord[] }>('/api/jobs?limit=30')?.jobs ?? []);
  const [tunnels, setTunnels] = useState<TunnelInfo[]>(() => readApiCache<{ tunnels: TunnelInfo[] }>('/api/tunnels')?.tunnels ?? []);
  const [templates, setTemplates] = useState<LLMTemplatePublic[]>(
    () => readApiCache<{ templates: LLMTemplatePublic[] }>('/api/llm-templates')?.templates ?? [],
  );
  const [taskTemplates, setTaskTemplates] = useState<TaskTemplateRecord[]>(
    () => readApiCache<{ templates: TaskTemplateRecord[] }>('/api/task-templates')?.templates ?? [],
  );
  const [backups, setBackups] = useState<BackupRecord[]>(
    () => readApiCache<{ backups: BackupRecord[] }>('/api/backups')?.backups ?? [],
  );
  const [cluster, setCluster] = useState<ClusterSummary | null>(() => readApiCache<ClusterSummary>('/api/cluster/summary'));
  const [pendingScopeCount, setPendingScopeCount] = useState<number>(
    () => readApiCache<{ pending_scopes: unknown[] }>('/api/intercepts/pending-scopes')?.pending_scopes?.length ?? 0,
  );
  const [settingsLoaded, setSettingsLoaded] = useState(() => Boolean(readApiCache<{ settings: FleetSettings }>('/api/settings/fleet')?.settings));
  const [fleetSettings, setFleetSettings] = useState<FleetSettings>(
    () =>
      readApiCache<{ settings: FleetSettings }>('/api/settings/fleet')?.settings ?? {
        auto_sync_enabled: true,
        auto_sync_interval_sec: 30,
        notify_webhook_url: '',
        ui_mode: 'simple',
        enabled_modules: DEFAULT_ENABLED_MODULES,
      },
  );

  const [preselectedDispatchTemplateId, setPreselectedDispatchTemplateId] = useState<string | null>(null);
  const [sessionFocus, setSessionFocus] = useState<{ nodeId: string; taskId?: string } | null>(null);
  const [deployJobId, setDeployJobId] = useState<string | null>(null);
  const [opsJobId, setOpsJobId] = useState<string | null>(null);

  // Command Palette, Approval Drawer, Settings Modal & Tunnel Drawer
  const [cmdOpen, setCmdOpen] = useState(false);
  const [approvalDrawerOpen, setApprovalDrawerOpen] = useState<boolean>(() => initialHashTab === 'command');
  const [settingsOpen, setSettingsOpen] = useState<boolean>(
    () => initialHashTab === 'kb' || initialHashTab === 'logs',
  );
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>(() => {
    if (initialHashTab === 'kb') return 'kb';
    if (initialHashTab === 'logs') return 'logs';
    return 'general';
  });
  const [tunnelDrawerOpen, setTunnelDrawerOpen] = useState(false);

  // Panel lock modal
  const [authLocked, setAuthLocked] = useState(false);
  const authLockedRef = useRef(authLocked);
  authLockedRef.current = authLocked;
  const [panelPassword, setPanelPassword] = useState('');
  const [authErr, setAuthErr] = useState('');

  // Console launcher modal
  const [consoleModal, setConsoleModal] = useState<{
    node: NodePublic;
    url: string;
    password: string;
  } | null>(null);

  // Embedded Sub-ARTEX SSO Workspace
  const [ssoWorkspace, setSsoWorkspace] = useState<{
    session: SsoSessionInfo;
    taskId?: string;
  } | null>(null);
  const [ssoLoading, setSsoLoading] = useState(false);

  // Toast
  const [toast, setToast] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const skipHashChangeRef = useRef(false);
  const activeHashRef = useRef<string>('#sessions');

  useEffect(() => {
    setVisitedViews((prev) => {
      if (prev.has(view)) return prev;
      const next = new Set(prev);
      next.add(view);
      return next;
    });
    if (view === 'dispatch') {
      activeHashRef.current = '#dispatch';
    } else if (view === 'nodes') {
      activeHashRef.current = '#nodes';
    } else if (view === 'llm') {
      activeHashRef.current = modelsTab === 'probe' ? '#probe' : '#llm';
    } else {
      activeHashRef.current = '#sessions';
    }
  }, [view, dispatchSubTab, modelsTab]);

  const applyRouteTab = useCallback((next: NavTab) => {
    if (next === 'command') {
      setApprovalDrawerOpen(true);
      return;
    }
    if (next === 'kb') {
      setSettingsCategory('kb');
      setSettingsOpen(true);
      return;
    }
    if (next === 'logs') {
      setSettingsCategory('logs');
      setSettingsOpen(true);
      return;
    }
    const targetView = mapTabToView(next);
    setView(targetView);
    if (targetView !== 'dispatch') {
      setOpenTemplatesSignal(0);
    }
    if (targetView !== 'nodes') {
      setNodesAddSignal(null);
    }
    if (next === 'dispatch') {
      setDispatchSubTab('queue');
    } else if (next === 'templates') {
      templateSignalSeqRef.current += 1;
      setOpenTemplatesSignal(templateSignalSeqRef.current);
    } else if (next === 'connect') {
      nodesAddSeqRef.current += 1;
      setNodesAddSignal({ mode: 'attach', seq: nodesAddSeqRef.current });
    } else if (next === 'deploy') {
      nodesAddSeqRef.current += 1;
      setNodesAddSignal({ mode: 'deploy', seq: nodesAddSeqRef.current });
    } else if (next === 'llm') {
      setModelsTab('work');
      setModelsTabSignal((n) => n + 1);
    } else if (next === 'probe') {
      setModelsTab('probe');
      setModelsTabSignal((n) => n + 1);
    }
  }, []);

  const navigateTab = useCallback(
    (next: NavTab) => {
      applyRouteTab(next);
      if (next !== 'command' && next !== 'kb' && next !== 'logs') {
        const targetHash = `#${next}`;
        if (window.location.hash !== targetHash) {
          skipHashChangeRef.current = true;
          window.location.hash = targetHash;
        }
      }
    },
    [applyRouteTab],
  );

  useEffect(() => {
    if (!window.location.hash) {
      window.history.replaceState(null, '', '#sessions');
    }
    const onHash = () => {
      if (skipHashChangeRef.current) {
        skipHashChangeRef.current = false;
        return;
      }
      applyRouteTab(parseHashTab());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [applyRouteTab]);

  const handleCloseApprovalDrawer = useCallback(() => {
    setApprovalDrawerOpen(false);
    if (window.location.hash === '#command') {
      window.history.replaceState(null, '', activeHashRef.current);
    }
  }, []);

  const handleCloseSettingsModal = useCallback(() => {
    setSettingsOpen(false);
    if (window.location.hash === '#kb' || window.location.hash === '#logs') {
      window.history.replaceState(null, '', activeHashRef.current);
    }
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('artex_fleet_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem('artex_fleet_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsMobileViewport(e.matches);
    };
    setIsMobileViewport(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const notify = useCallback((type: 'success' | 'error', msg: string) => {
    setToast({ type, msg });
    window.setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 4500);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const h = await apiFetch<HealthInfo>('/api/health');
      setHealth(h);
      if (h.auth_required && !getPanelToken()) {
        setAuthLocked(true);
        return;
      }
      const [nRes, jRes, tRes, tplRes, taskTplRes, bRes, cRes, sRes, scopeRes] = await Promise.all([
        apiFetch<{ nodes: NodePublic[] }>('/api/nodes'),
        apiFetch<{ jobs: JobRecord[] }>('/api/jobs?limit=30'),
        apiFetch<{ tunnels: TunnelInfo[] }>('/api/tunnels'),
        apiFetch<{ templates: LLMTemplatePublic[] }>('/api/llm-templates'),
        apiFetch<{ templates: TaskTemplateRecord[] }>('/api/task-templates'),
        apiFetch<{ backups: BackupRecord[] }>('/api/backups'),
        apiFetch<ClusterSummary>('/api/cluster/summary'),
        apiFetch<{ settings: FleetSettings }>('/api/settings/fleet'),
        apiFetch<{ pending_scopes: unknown[] }>('/api/intercepts/pending-scopes').catch(() => null),
      ]);
      setNodes(nRes.nodes);
      setJobs(jRes.jobs);
      setTunnels(tRes.tunnels);
      setTemplates(tplRes.templates);
      setTaskTemplates(taskTplRes.templates);
      setBackups(bRes.backups);
      setCluster(cRes);
      if (scopeRes && Array.isArray(scopeRes.pending_scopes)) {
        setPendingScopeCount(scopeRes.pending_scopes.length);
      }
      if (sRes?.settings) {
        setFleetSettings(sRes.settings);
        setSettingsLoaded(true);
      }
      setAuthLocked(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!authLockedRef.current && !msg.includes('Panel authentication required')) {
        console.error(err);
      }
    }
  }, []);

  useEffect(() => {
    onUnauthorized(() => setAuthLocked(true));
    void refreshAll();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshAll();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [refreshAll]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openSession = useCallback(
    (nodeId: string, taskId?: string) => {
      setSessionFocus({ nodeId, taskId });
      navigateTab('sessions');
    },
    [navigateTab],
  );

  const dispatchWithTemplate = useCallback(
    (templateId: string) => {
      setPreselectedDispatchTemplateId(templateId);
      navigateTab('dispatch');
    },
    [navigateTab],
  );

  const handleCollectSessionsQuick = useCallback(async () => {
    try {
      const res = await apiFetch<{ collected: number }>('/api/sessions/collect', { method: 'POST', body: '{}' });
      notify('success', `已同步 ${res.collected} 个会话`);
      navigateTab('sessions');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  }, [notify, navigateTab]);

  const handlePanelLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthErr('');
    try {
      const res = await apiFetch<{ token: string }>('/api/panel-auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: panelPassword }),
      });
      setPanelToken(res.token);
      setAuthLocked(false);
      setPanelPassword('');
      await refreshAll();
    } catch (err) {
      setAuthErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEnterNodePanel = useCallback(
    async (nodeOrId: NodePublic | string, nextPath?: string, taskId?: string) => {
      const nodeId = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId.id;
      if (!nodeId) return;
      const defaultPath =
        nextPath ||
        (taskId ? `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions` : '/function/tasks/');
      setSsoLoading(true);
      try {
        const session = await apiFetch<SsoSessionInfo>(`/api/nodes/${nodeId}/sso-session`, {
          method: 'POST',
          body: JSON.stringify({ next_path: defaultPath }),
        });
        setSsoWorkspace((prev) => ({
          session,
          taskId: taskId !== undefined ? taskId : prev?.session.node_id === nodeId ? prev.taskId : undefined,
        }));
        if (!session.auto_logged_in) {
          if (session.has_saved_password || session.sso_error) {
            notify(
              'error',
              `子面板已打开，自动登录失败（${session.sso_error || '请检查密码'}），请手动登录`,
            );
          } else {
            notify('success', '子面板已打开，请手动输入密码登录');
          }
        }
        void refreshAll();
      } catch (err) {
        notify('error', `无法进入子面板: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSsoLoading(false);
      }
    },
    [notify, refreshAll],
  );

  const handleOpenConsole = async (node: NodePublic) => {
    try {
      let url =
        node.access_mode === 'direct'
          ? (node.artex_url || `http://${node.host}:${node.artex_port}`).replace(/\/+$/, '')
          : `http://${node.host}:${node.artex_port}`;
      if (node.access_mode !== 'direct') {
        const tRes = await apiFetch<{ tunnel: TunnelInfo }>(`/api/nodes/${node.id}/tunnel`, {
          method: 'POST',
        });
        url = tRes.tunnel.url;
      }
      const pwRes = await apiFetch<{ password: string }>(
        `/api/nodes/${node.id}/reveal-artex-password`,
        { method: 'POST' },
      ).catch(() => ({ password: '' }));

      setConsoleModal({
        node,
        url,
        password: pwRes.password || '',
      });
      void refreshAll();
    } catch (err) {
      notify('error', `无法打通节点控制台: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCloseTunnel = async (nodeId: string) => {
    try {
      await apiFetch(`/api/nodes/${nodeId}/tunnel`, { method: 'DELETE' });
      notify('success', 'SSH 隧道已断开');
      await refreshAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCloseAllTunnels = async () => {
    try {
      await Promise.all(tunnels.map((t) => apiFetch(`/api/nodes/${t.nodeId}/tunnel`, { method: 'DELETE' })));
      notify('success', '已断开全部活跃隧道');
      await refreshAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncCluster = async () => {
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      notify('success', `已开始同步 ${res.job.total_nodes} 台节点`);
      window.setTimeout(() => {
        void refreshAll();
      }, 2500);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const pendingCount = (cluster?.totals.pending_intercepts ?? 0) + pendingScopeCount;
  const runningNodes = health?.running_nodes ?? 0;
  const totalNodes = health?.total_nodes ?? nodes.length;
  const onlineTone =
    totalNodes === 0
      ? 'bg-[#aeaeb2] dark:bg-[#636366]'
      : runningNodes === totalNodes
        ? 'bg-[var(--apple-green)]'
        : runningNodes > 0
          ? 'bg-[var(--apple-orange)]'
          : 'bg-[var(--apple-red)]';
  const onlineLabel =
    totalNodes === 0
      ? '暂无节点'
      : runningNodes === totalNodes
        ? '全部节点在线'
        : runningNodes > 0
          ? '部分节点离线'
          : '节点全部离线';

  /*
   * Sidebar row (sidebars.md › Best practices): rounded selection capsule,
   * icons stay monochrome except the active item, which takes the accent color.
   */
  const renderSidebarItem = (opts: {
    id: string;
    label: string;
    icon: React.FC<{ className?: string }>;
    active: boolean;
    badge?: number;
    onClick: () => void;
  }) => {
    const Icon = opts.icon;
    return (
      <button
        key={opts.id}
        type="button"
        onClick={opts.onClick}
        title={opts.label}
        aria-current={opts.active ? 'page' : undefined}
        className={`group relative w-full h-8 flex items-center ${
          effectiveCollapsed ? 'justify-center px-0' : 'justify-between pl-2.5 pr-2'
        } rounded-[8px] text-[13px] leading-none whitespace-nowrap transition-[background-color,color,transform] duration-150 active:scale-[0.98] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${
          opts.active
            ? 'bg-[var(--sidebar-selection)] text-ink font-semibold'
            : 'text-ink-secondary hover:text-ink hover:bg-fill-3 font-medium'
        }`}
      >
        <span className="flex items-center gap-2.5 min-w-0 overflow-hidden">
          <Icon
            className={`w-[17px] h-[17px] shrink-0 transition-colors ${
              opts.active ? 'text-brand-fg' : 'text-ink-muted group-hover:text-ink-secondary'
            }`}
          />
          {!effectiveCollapsed && <span className="whitespace-nowrap">{opts.label}</span>}
        </span>
        {!effectiveCollapsed && opts.badge !== undefined && opts.badge > 0 && (
          <span className="min-w-[20px] h-[18px] px-1.5 inline-flex items-center justify-center text-[11px] rounded-full font-medium tabular-nums bg-fill-3 text-ink-muted shrink-0">
            {opts.badge}
          </span>
        )}
      </button>
    );
  };

  const sidebarToggle = !isMobileViewport && (
    <button
      type="button"
      onClick={() => setSidebarCollapsed((v) => !v)}
      title={effectiveCollapsed ? '显示边栏' : '隐藏边栏'}
      aria-label={effectiveCollapsed ? '显示边栏' : '隐藏边栏'}
      aria-expanded={!effectiveCollapsed}
      className="w-7 h-7 inline-flex items-center justify-center rounded-[7px] text-ink-muted hover:text-ink hover:bg-fill-3 active:scale-95 transition shrink-0 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35"
    >
      <PanelLeft className="w-[17px] h-[17px]" />
    </button>
  );

  return (
    <div className="h-screen flex bg-canvas text-ink transition-colors overflow-hidden">
      {/*
        Sidebar — Tahoe-style floating Liquid Glass panel (functional layer).
        liquid-glass.md › The two layers; sidebars.md › Best practices
        ("Consider letting people hide the sidebar"; no critical actions at the bottom).
      */}
      <aside
        className={`${
          effectiveCollapsed ? 'w-[60px] sm:w-[64px]' : 'w-[204px] sm:w-[224px]'
        } shrink-0 p-2 pr-0 flex ${isMobileViewport ? '' : 'transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]'}`}
      >
        <div className="flex-1 min-w-0 rounded-[16px] apple-glass-sidebar-floating flex flex-col overflow-hidden">
          {/* Brand + sidebar toggle */}
          <div
            className={`h-[52px] flex items-center shrink-0 ${
              effectiveCollapsed ? 'justify-center px-1.5' : 'justify-between pl-3.5 pr-2'
            }`}
          >
            {effectiveCollapsed ? (
              sidebarToggle || (
                <span className="w-6 h-6 rounded-[7px] bg-[linear-gradient(180deg,#3a3a3c,#1c1c1e)] dark:bg-[linear-gradient(180deg,#f5f5f7,#d1d1d6)] grid place-items-center shadow-[0_0.5px_1px_rgba(0,0,0,0.2)] shrink-0">
                  <span className="w-[7px] h-[7px] rounded-full bg-white dark:bg-[#1c1c1e]" />
                </span>
              )
            ) : (
              <>
                <div className="flex items-center gap-2 min-w-0 overflow-hidden">
                  <span
                    aria-hidden="true"
                    className="w-6 h-6 rounded-[7px] bg-[linear-gradient(180deg,#3a3a3c,#1c1c1e)] dark:bg-[linear-gradient(180deg,#f5f5f7,#d1d1d6)] grid place-items-center shadow-[0_0.5px_1px_rgba(0,0,0,0.2)] shrink-0"
                  >
                    <span className="w-[7px] h-[7px] rounded-full bg-white dark:bg-[#1c1c1e]" />
                  </span>
                  <span className="text-[13px] font-semibold tracking-[-0.01em] text-ink whitespace-nowrap">
                    ArtexFleet Lite
                  </span>
                </div>
                {sidebarToggle}
              </>
            )}
          </div>

          {/* Primary workspaces */}
          <nav className="px-2 pt-1" aria-label="主工作区">
            {!effectiveCollapsed && (
              <div className="px-2.5 pb-1 pt-1 text-[11px] font-semibold text-ink-muted tracking-[0.01em]">工作区</div>
            )}
            <div className="space-y-0.5">
              {PRIMARY_NAV.map((item) =>
                renderSidebarItem({
                  id: item.id,
                  label: item.label,
                  icon: item.icon,
                  active: view === item.id,
                  onClick: () => navigateTab(item.id),
                }),
              )}
            </div>
          </nav>

          {/* Configuration */}
          <nav className="px-2 pt-4" aria-label="配置与系统">
            {!effectiveCollapsed ? (
              <div className="px-2.5 pb-1 text-[11px] font-semibold text-ink-muted tracking-[0.01em]">配置</div>
            ) : (
              <div className="mx-2.5 mb-2 apple-hairline-t" />
            )}
            <div className="space-y-0.5">
              {renderSidebarItem({
                id: 'llm',
                label: '模型',
                icon: Cpu,
                active: view === 'llm',
                onClick: () => navigateTab('llm'),
              })}
              {renderSidebarItem({
                id: 'settings',
                label: '设置',
                icon: Settings,
                active: settingsOpen,
                onClick: () => {
                  setSettingsCategory('general');
                  setSettingsOpen(true);
                },
              })}
            </div>
          </nav>

          <div className="flex-1" />

          {/* Quiet, non-critical footer status (sidebars.md › Desktop: nothing critical at the bottom) */}
          {!effectiveCollapsed && (
            <div className="px-4 pb-3.5 pt-2 text-[11px] text-ink-muted flex items-center gap-1.5 whitespace-nowrap overflow-hidden">
              <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${onlineTone}`} />
              <span className="truncate">{onlineLabel}</span>
            </div>
          )}
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/*
          Window toolbar (functional layer). toolbars.md › Titles: concise title on the leading side;
          toolbars.md › Item groupings: at most three groups → [status pills] [search] [appearance].
        */}
        <header className="h-[52px] pl-4 pr-3 sm:pl-6 sm:pr-4 apple-glass-toolbar flex items-center justify-between gap-2 sm:gap-4 shrink-0 min-w-0 z-10">
          <h1 className="text-[17px] leading-[22px] font-semibold tracking-[-0.015em] text-ink whitespace-nowrap truncate min-w-0">
            {VIEW_TITLES[view]}
          </h1>

          <div className="ml-auto flex items-center gap-1 sm:gap-1.5 shrink-0 min-w-0">
            {/* Group 1 — status: on-demand capsules appear to the left of the fixed-width node pill */}
            {pendingCount > 0 && (
              <AppleToolbarPill
                tone="danger"
                live
                onClick={() => setApprovalDrawerOpen(true)}
                title="打开待审批"
                ariaLabel={`${pendingCount} 项待审批`}
                className="apple-pop-in px-2.5 sm:px-3"
              >
                <span className="tabular-nums font-semibold">{pendingCount}</span>
                <span className="hidden sm:inline">待审批</span>
              </AppleToolbarPill>
            )}

            {tunnels.length > 0 && (
              <AppleToolbarPill
                tone="accent"
                icon={Network}
                onClick={() => setTunnelDrawerOpen(true)}
                title="查看活跃 SSH 隧道"
                ariaLabel={`${tunnels.length} 条活跃隧道`}
                className="apple-pop-in px-2.5"
              >
                <span className="hidden sm:inline">隧道</span>
                <span className="tabular-nums">{tunnels.length}</span>
              </AppleToolbarPill>
            )}

            <AppleToolbarPill
              onClick={() => navigateTab('nodes')}
              title={`${onlineLabel} · 查看节点`}
              ariaLabel={`${runningNodes}/${totalNodes} 节点在线`}
              dotClassName={onlineTone}
              className="w-[64px] sm:w-[124px] px-2 sm:px-3"
            >
              <span className="tabular-nums">
                {runningNodes}/{totalNodes}
              </span>
              <span className="hidden sm:inline text-ink-muted font-normal">节点在线</span>
            </AppleToolbarPill>

            <span aria-hidden="true" className="hidden sm:block w-px h-4 bg-separator mx-1" />

            {/* Group 2 — Spotlight trigger with keycap */}
            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              title="快速搜索 (⌘K / Ctrl+K)"
              aria-label="快速搜索"
              aria-keyshortcuts="Meta+K Control+K"
              className="h-8 w-8 sm:w-[148px] px-0 sm:pl-2.5 sm:pr-1.5 rounded-full inline-flex items-center justify-center sm:justify-between gap-1.5 whitespace-nowrap text-[12.5px] text-ink-muted bg-fill-3 hover:bg-fill-2 active:scale-[0.98] transition shrink-0 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35"
            >
              <span className="inline-flex items-center gap-1.5">
                <Search className="w-[15px] h-[15px] shrink-0" />
                <span className="hidden sm:inline">搜索</span>
              </span>
              <span className="hidden sm:inline-flex items-center gap-0.5">
                <AppleKbd>⌘</AppleKbd>
                <AppleKbd>K</AppleKbd>
              </span>
            </button>

            {/* Group 3 — appearance (monochrome symbol, fixed 32px so nothing shifts) */}
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              title={theme === 'dark' ? '切至浅色外观' : '切至深色外观'}
              aria-label={theme === 'dark' ? '切至浅色外观' : '切至深色外观'}
              className="w-8 h-8 rounded-full inline-flex items-center justify-center text-ink-secondary hover:text-ink hover:bg-fill-3 active:scale-95 transition shrink-0 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35"
            >
              <span className="relative w-[17px] h-[17px]">
                <Sun
                  className={`absolute inset-0 w-[17px] h-[17px] transition-[opacity,transform] duration-300 ${
                    theme === 'dark' ? 'opacity-100 rotate-0 scale-100' : 'opacity-0 -rotate-45 scale-75'
                  }`}
                />
                <Moon
                  className={`absolute inset-0 w-[17px] h-[17px] transition-[opacity,transform] duration-300 ${
                    theme === 'dark' ? 'opacity-0 rotate-45 scale-75' : 'opacity-100 rotate-0 scale-100'
                  }`}
                />
              </span>
            </button>
          </div>
        </header>


        <main className="flex-1 min-h-0 p-6 overflow-y-auto scrollbar-stable bg-canvas apple-scroll-edge-top">
          {visitedViews.has('sessions') && (
            <div className={view === 'sessions' ? '' : 'hidden'} aria-hidden={view !== 'sessions'}>
              <AgentSessionsPage
                isActive={view === 'sessions'}
                nodes={nodes}
                cluster={cluster}
                onRefresh={refreshAll}
                llmTemplates={templates}
                focusTarget={sessionFocus}
                onClearFocusTarget={() => setSessionFocus(null)}
                onEnterNodePanel={(node, nextPath) => void handleEnterNodePanel(node, nextPath)}
                onQuickCreateTask={() => navigateTab('dispatch')}
                onOpenProbeModels={() => navigateTab('probe')}
                notify={notify}
              />
            </div>
          )}

          {visitedViews.has('dispatch') && (
            <div className={view === 'dispatch' ? '' : 'hidden'} aria-hidden={view !== 'dispatch'}>
              <DispatchPage
                isActive={view === 'dispatch'}
                nodes={nodes}
                taskTemplates={taskTemplates}
                llmTemplates={templates}
                initialSubTab={dispatchSubTab}
                openTemplatesSignal={openTemplatesSignal}
                onConsumeTemplatesSignal={() => setOpenTemplatesSignal(0)}
                onTemplatesDrawerClose={() => {
                  if (window.location.hash === '#templates') {
                    window.history.replaceState(null, '', activeHashRef.current);
                  }
                }}
                onSubTabChange={(sub) => {
                  setDispatchSubTab(sub);
                  if (window.location.hash !== '#dispatch') {
                    window.history.replaceState(null, '', '#dispatch');
                  }
                }}
                onJobStarted={(jobId) => setOpsJobId(jobId)}
                preselectedTemplateId={preselectedDispatchTemplateId}
                onClearPreselectedTemplate={() => setPreselectedDispatchTemplateId(null)}
                onNavigate={navigateTab}
                onOpenSession={openSession}
                onRefresh={refreshAll}
                notify={notify}
              />
            </div>
          )}

          {visitedViews.has('nodes') && (
            <div className={view === 'nodes' ? '' : 'hidden'} aria-hidden={view !== 'nodes'}>
              <NodesPage
                nodes={nodes}
                cluster={cluster}
                backups={backups}
                templates={templates}
                defaults={health?.defaults || null}
                deployJobId={deployJobId}
                onDeployJobStarted={(id) => setDeployJobId(id)}
                onStartJob={(id) => setOpsJobId(id)}
                openAddModeSignal={nodesAddSignal}
                onConsumeAddModeSignal={() => {
                  setNodesAddSignal(null);
                }}
                onAddDrawerClose={() => {
                  if (window.location.hash === '#connect' || window.location.hash === '#deploy') {
                    window.history.replaceState(null, '', '#nodes');
                  }
                }}
                onRefresh={refreshAll}
                notify={notify}
                onEnterNodePanel={(node) => void handleEnterNodePanel(node)}
                onOpenConsole={handleOpenConsole}
                onGoDeploy={(ids) => {
                  nodesAddSeqRef.current += 1;
                  setNodesAddSignal({ mode: 'deploy', seq: nodesAddSeqRef.current, nodeIds: ids });
                }}
              />
            </div>
          )}

          {visitedViews.has('llm') && (
            <div className={view === 'llm' ? '' : 'hidden'} aria-hidden={view !== 'llm'}>
              <ModelsWorkspacePage
                nodes={nodes}
                templates={templates}
                initialTab={modelsTab}
                tabSignal={modelsTabSignal}
                onTabChange={(next) => {
                  setModelsTab(next);
                  const targetHash = next === 'probe' ? '#probe' : '#llm';
                  if (window.location.hash !== targetHash) {
                    window.history.replaceState(null, '', targetHash);
                  }
                }}
                onOpenSession={openSession}
                onRefresh={refreshAll}
                notify={notify}
              />
            </div>
          )}
        </main>
      </div>

      {ssoWorkspace && (
        <NodeConsoleWorkspace
          session={ssoWorkspace.session}
          nodes={nodes}
          taskId={ssoWorkspace.taskId}
          loading={ssoLoading}
          onExit={() => setSsoWorkspace(null)}
          onSwitchNode={(nodeId, nextPath) => void handleEnterNodePanel(nodeId, nextPath)}
          onOpenCredsModal={(node) => void handleOpenConsole(node)}
        />
      )}

      <ApprovalDrawer
        open={approvalDrawerOpen}
        onClose={handleCloseApprovalDrawer}
        onChanged={refreshAll}
        onOpenSession={(nodeId, taskId) => {
          handleCloseApprovalDrawer();
          openSession(nodeId, taskId);
        }}
        onOpenPolicySettings={() => {
          handleCloseApprovalDrawer();
          setSettingsCategory('patrol');
          setSettingsOpen(true);
        }}
        notify={notify}
      />

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        nodes={nodes}
        taskTemplates={taskTemplates}
        theme={theme}
        pendingCount={pendingCount}
        tunnelsCount={tunnels.length}
        onNavigate={navigateTab}
        onOpenSession={openSession}
        onEnterNodePanel={(node) => void handleEnterNodePanel(node)}
        onOpenConsole={handleOpenConsole}
        onDispatchWithTemplate={dispatchWithTemplate}
        onSyncCluster={() => void handleSyncCluster()}
        onCollectSessions={() => void handleCollectSessionsQuick()}
        onOpenTunnels={() => setTunnelDrawerOpen(true)}
        onOpenApprovals={() => setApprovalDrawerOpen(true)}
        onOpenSettings={(cat) => {
          setSettingsCategory(cat || 'general');
          setSettingsOpen(true);
        }}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
      />

      <FleetSettingsModal
        open={settingsOpen}
        onClose={handleCloseSettingsModal}
        nodes={nodes}
        settings={fleetSettings}
        settingsLoaded={settingsLoaded}
        autoSync={cluster?.auto_sync ?? null}
        initialCategory={settingsCategory}
        theme={theme}
        onThemeChange={setTheme}
        jobs={jobs}
        onRefreshJobs={refreshAll}
        onSaved={(next) => {
          setFleetSettings(next);
          setSettingsLoaded(true);
          void refreshAll();
        }}
        notify={notify}
      />

      {/* SSH Tunnels Drawer */}
      <Drawer
        open={tunnelDrawerOpen}
        onClose={() => setTunnelDrawerOpen(false)}
        title="SSH 隧道"
        subtitle="本地端口转发至节点 127.0.0.1"
        maxWidth="max-w-xl"
        headerExtra={
          tunnels.length > 0 ? (
            <button
              type="button"
              onClick={handleCloseAllTunnels}
              className={`h-7 min-w-[76px] px-2.5 text-[12.5px] font-medium inline-flex items-center justify-center whitespace-nowrap shrink-0 ${BTN_DESTRUCTIVE_QUIET}`}
            >
              断开全部
            </button>
          ) : undefined
        }
      >
        {tunnels.length === 0 ? (
          <AppleEmptyState
            icon={Network}
            title="没有活跃的隧道"
            description="在「节点」页的操作菜单中打开 SSH 控制台，即可建立本地端口转发。"
          />
        ) : (
          <div className="space-y-3">
            {tunnels.map((t) => (
              <div
                key={t.nodeId}
                className="apple-card p-4 flex flex-col gap-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold text-ink flex items-center gap-2">
                      <span aria-hidden="true" className="w-2 h-2 rounded-full bg-[var(--apple-green)] apple-live-dot text-[var(--apple-green)] shrink-0" />
                      <span className="truncate">{t.nodeName}</span>
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-ink-muted font-mono truncate">
                      远端 {t.remoteHost} (127.0.0.1:{t.remotePort})
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCloseTunnel(t.nodeId)}
                    className={`h-7 min-w-[68px] px-2.5 text-[12px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_DESTRUCTIVE_QUIET}`}
                  >
                    <Unplug className="w-3.5 h-3.5 shrink-0" /> 断开
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 bg-fill-3/70 rounded-[9px] pl-3 pr-1.5 py-1.5">
                  <code className="text-[12px] font-mono text-ink truncate">{t.url}</code>
                  <div className="flex items-center gap-2">
                    <CopyButton text={t.url} />
                    <a
                      href={t.url}
                      target="_blank"
                      rel="noreferrer"
                      className={`h-7 min-w-[64px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_TINTED}`}
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" /> 打开
                    </a>
                  </div>
                </div>

                <div className="text-[11.5px] text-ink-muted tabular-nums">
                  建立于 {new Date(t.createdAt).toLocaleString()}
                </div>
              </div>
            ))}
          </div>
        )}
      </Drawer>

      {/* Console Launcher Modal */}
      <Modal
        open={Boolean(consoleModal)}
        onClose={() => setConsoleModal(null)}
        title={consoleModal ? `节点控制台 · ${consoleModal.node.name}` : ''}
        subtitle={
          consoleModal?.node.access_mode === 'direct' ? '直连' : 'SSH 隧道转发'
        }
      >
        {consoleModal && (
          <div className="space-y-4 text-sm">
            <div className="bg-fill-3/60 rounded-[12px] p-3.5 space-y-2">
              <div className="text-[11.5px] font-medium text-ink-muted">本地访问地址</div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="text-ink font-mono text-[13px] break-all">{consoleModal.url}</code>
                <div className="flex items-center gap-2">
                  <CopyButton text={consoleModal.url} label="复制地址" />
                  <a
                    href={consoleModal.url}
                    target="_blank"
                    rel="noreferrer"
                    className={`h-7 min-w-[108px] px-3 text-[12.5px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_PRIMARY}`}
                  >
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" /> 新标签页打开
                  </a>
                </div>
              </div>
            </div>

            {consoleModal.node.artex_url &&
              consoleModal.node.artex_url.replace(/\/+$/, '') !== consoleModal.url.replace(/\/+$/, '') && (
                <div className="bg-fill-3/60 rounded-[12px] p-3.5 space-y-2">
                  <div className="text-[11.5px] font-medium text-ink-muted">公网地址 (Nginx)</div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="text-ink font-mono text-[12px] break-all">
                      {consoleModal.node.artex_url}
                    </code>
                    <div className="flex items-center gap-2 shrink-0">
                      <CopyButton text={consoleModal.node.artex_url} label="复制地址" />
                      <a
                        href={consoleModal.node.artex_url}
                        target="_blank"
                        rel="noreferrer"
                        className={`h-7 min-w-[68px] px-2.5 text-[12px] inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5 shrink-0" /> 打开
                      </a>
                    </div>
                  </div>
                </div>
              )}

            <div className="bg-fill-3/60 rounded-[12px] p-3.5 space-y-2">
              <div className="text-[11.5px] font-medium text-ink-muted flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5" /> 登录凭据（用户名：ARTEX）
              </div>
              {consoleModal.password ? (
                <div className="flex items-center justify-between gap-2">
                  <code className="text-ink font-mono text-[13px] tracking-wide break-all">
                    {consoleModal.password}
                  </code>
                  <CopyButton text={consoleModal.password} label="复制密码" />
                </div>
              ) : (
                <div className="text-[12px] text-ink-muted">
                  未保存密码，请使用初始化时设置的密码。
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Panel Lock Modal */}
      <Modal open={authLocked} onClose={() => {}} title="登录 ArtexFleet Lite" maxWidth="max-w-md">
        <form onSubmit={handlePanelLogin} className="space-y-4">
          <div className="flex flex-col items-center text-center gap-2 pt-1 pb-1">
            <span
              aria-hidden="true"
              className="w-12 h-12 rounded-[12px] bg-[linear-gradient(180deg,#3a3a3c,#1c1c1e)] dark:bg-[linear-gradient(180deg,#f5f5f7,#d1d1d6)] grid place-items-center shadow-[0_1px_2px_rgba(0,0,0,0.2)]"
            >
              <Lock className="w-5 h-5 text-white dark:text-[#1c1c1e]" />
            </span>
            <p className="text-[12.5px] text-ink-muted">请输入管理密码解锁。</p>
          </div>
          <input
            type="password"
            required
            value={panelPassword}
            onChange={(e) => setPanelPassword(e.target.value)}
            placeholder="管理密码"
            className={INPUT_CLS}
          />
          {authErr && (
            <div role="alert" className="flex items-start gap-1.5 text-[12px] text-danger">
              <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>{authErr}</span>
            </div>
          )}
          <button type="submit" className={`w-full h-9 text-[13px] inline-flex items-center justify-center whitespace-nowrap ${BTN_PRIMARY}`}>
            解锁
          </button>
        </form>
      </Modal>

      {/* Toast */}
      {toast && (
        <div
          role={toast.type === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 max-w-[min(420px,calc(100vw-2.5rem))] pl-3 pr-1.5 py-1.5 rounded-full apple-glass-floating apple-pop-in flex items-center gap-2 text-[13px] text-ink"
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-[18px] h-[18px] shrink-0 text-[var(--apple-green)]" />
          ) : (
            <AlertCircle className="w-[18px] h-[18px] shrink-0 text-[var(--apple-red)]" />
          )}
          <span className="min-w-0 break-words leading-[18px] py-0.5">{toast.msg}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
            className="w-7 h-7 inline-flex items-center justify-center rounded-full text-ink-muted hover:text-ink hover:bg-fill-3 transition shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};

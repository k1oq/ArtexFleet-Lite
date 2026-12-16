import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Dices,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Package,
  Play,
  Plus,
  RotateCcw,
  Server,
  Terminal,
  Upload,
  XCircle,
} from 'lucide-react';
import { apiFetch, apiUploadStreamFile, openJobStream } from '../api';
import { CopyButton } from '../components/CopyButton';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import type {
  DeployMode,
  DeployResourceProfile,
  FleetSettings,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  LocalBundleInfo,
  NavTab,
  NodePublic,
} from '../types';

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
  for (let i = chars.length; i < length; i++) {
    chars.push(pickChar(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j =
      typeof globalThis.crypto?.getRandomValues === 'function'
        ? globalThis.crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1)
        : Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

interface DeployPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  defaults: HealthInfo['defaults'] | null;
  preselectedNodeIds: string[];
  activeJobId: string | null;
  jobs: JobRecord[];
  onNavigate?: (tab: NavTab) => void;
  onSelectJob: (id: string) => void;
  onJobStarted: (jobId: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const DeployPage: React.FC<DeployPageProps> = ({
  nodes,
  templates,
  defaults,
  preselectedNodeIds,
  activeJobId,
  jobs,
  onNavigate,
  onSelectJob,
  onJobStarted,
  onRefresh,
  notify,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(preselectedNodeIds);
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

  // Undeployed node filtering & inline SSH server onboarding (Item #5)
  const [showDeployedNodes, setShowDeployedNodes] = useState(false);
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [addServerTab, setAddServerTab] = useState<'single' | 'bulk'>('single');
  const [newHost, setNewHost] = useState('');
  const [newSshPort, setNewSshPort] = useState(22);
  const [newSshUser, setNewSshUser] = useState('root');
  const [newSshPassword, setNewSshPassword] = useState('');
  const [newNodeName, setNewNodeName] = useState('');
  const [addingServer, setAddingServer] = useState(false);
  const [bulkSshText, setBulkSshText] = useState('');
  const [bulkImportErrors, setBulkImportErrors] = useState<Array<{ line: number; raw: string; error: string }>>([]);

  const [submitting, setSubmitting] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<{
    env_preview: string;
    compose_preview: string;
    selinux_overlay: string;
    nginx_preview?: string;
  } | null>(null);

  // Live Job Monitor State
  const [liveJob, setLiveJob] = useState<JobRecord | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string>('');
  const [logFilter, setLogFilter] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const logRef = useRef<HTMLPreElement | null>(null);

  const undeployedNodes = useMemo(
    () => nodes.filter((n) => !n.artex_initialized && n.status !== 'running'),
    [nodes],
  );
  const deployedNodes = useMemo(
    () => nodes.filter((n) => n.artex_initialized || n.status === 'running'),
    [nodes],
  );
  const visibleNodes = showDeployedNodes ? nodes : undeployedNodes;

  useEffect(() => {
    if (preselectedNodeIds.length > 0) {
      setSelectedIds(preselectedNodeIds);
      const hasPreselectedDeployed = nodes.some(
        (n) => preselectedNodeIds.includes(n.id) && (n.artex_initialized || n.status === 'running'),
      );
      if (hasPreselectedDeployed) {
        setShowDeployedNodes(true);
      }
    }
  }, [preselectedNodeIds, nodes]);

  useEffect(() => {
    let active = true;
    Promise.all([
      apiFetch<{ settings: FleetSettings }>('/api/settings/fleet'),
      apiFetch<{ bundles: LocalBundleInfo[]; default_bundle_file?: string }>('/api/deploy/bundles'),
    ])
      .then(([res, bRes]) => {
        if (!active) return;
        const s = res.settings;
        const mode: DeployMode = s.custom_deploy_mode === 'source' ? 'source' : 'bundle';
        setDeployMode(mode);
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
  }, []);

  useEffect(() => {
    if (defaults) {
      if (!skillsDir && defaults.skills_dir) setSkillsDir(defaults.skills_dir);
    }
  }, [defaults, skillsDir]);

  useEffect(() => {
    if (!activeJobId) return;
    const close = openJobStream(activeJobId, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setLiveJob(ev.job);
        setFocusedNodeId((cur) => cur || ev.job.nodes?.[0]?.node_id || '');
        if (ev.type === 'job' && ev.job.status !== 'running') {
          void onRefresh();
        }
      } else if (ev.type === 'node') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          const nodesList = (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n));
          return { ...prev, nodes: nodesList };
        });
      } else if (ev.type === 'log') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          const nodesList = (prev.nodes || []).map((n) =>
            n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
          );
          return { ...prev, nodes: nodesList };
        });
      }
    });
    return close;
  }, [activeJobId, onRefresh]);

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

  const selectedBundle = useMemo(
    () => bundles.find((b) => b.filename === bundleFile) || null,
    [bundles, bundleFile],
  );
  const availableArmorPresets = selectedBundle?.armor_presets || [];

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
        `离线部署包上传完成: ${res.bundle.filename} (${(res.bundle.size_bytes / 1024 / 1024).toFixed(1)} MB)`,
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
      notify('error', '请输入要保存的 ARTEX 授权码');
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
      notify('success', clear ? '已清除默认 ARTEX 授权码' : '默认 ARTEX 授权码已加密保存');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLicense(false);
    }
  };

  const buildPayload = () => ({
    node_ids: selectedIds,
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

  const handleQuickAddSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    const host = newHost.trim();
    if (!host) {
      notify('error', '请输入服务器 IP 或域名');
      return;
    }
    const sshUser = newSshUser.trim() || 'root';
    setAddingServer(true);
    try {
      const res = await apiFetch<{ node: NodePublic }>('/api/nodes', {
        method: 'POST',
        body: JSON.stringify({
          name: newNodeName.trim() || host,
          host,
          ssh_port: Number(newSshPort) || 22,
          ssh_user: sshUser,
          auth_type: 'password',
          ssh_password: newSshPassword,
          use_sudo: sshUser !== 'root',
          sudo_password: sshUser !== 'root' ? newSshPassword : '',
          deploy_dir: deployDir.trim() || '/opt/artex',
          deploy_mode: deployMode,
          deploy_arch: 'v03_lite',
          artex_bind_addr: bindAddr,
          artex_port: Number(artexPort) || 8787,
          access_mode: 'tunnel',
        }),
      });
      await onRefresh();
      setSelectedIds((prev) => (prev.includes(res.node.id) ? prev : [...prev, res.node.id]));
      setNewHost('');
      setNewSshPassword('');
      setNewNodeName('');
      notify('success', `已添加待部署服务器「${res.node.name}」并自动勾选`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setAddingServer(false);
    }
  };

  const handleQuickBulkImport = async () => {
    if (!bulkSshText.trim()) {
      notify('error', '请输入服务器列表（每行一台）');
      return;
    }
    setAddingServer(true);
    try {
      const res = await apiFetch<{
        created: NodePublic[];
        errors: Array<{ line: number; raw: string; error: string }>;
      }>('/api/nodes/bulk-import', {
        method: 'POST',
        body: JSON.stringify({ text: bulkSshText }),
      });
      setBulkImportErrors(res.errors || []);
      const createdIds = (res.created || []).map((n) => n.id);
      if (createdIds.length > 0) {
        // Keep only rejected lines so correcting them cannot import successful nodes twice.
        setBulkSshText((prev) => prev === bulkSshText ? res.errors.map((e) => e.raw).join('\n') : prev);
        if (!res.errors.length) setAddServerOpen(false);
        await onRefresh();
        setSelectedIds((prev) => Array.from(new Set([...prev, ...createdIds])));
        notify('success', `已导入 ${createdIds.length} 台待部署服务器并自动勾选`);
      } else {
        notify('error', '未导入任何有效服务器，请检查格式');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setAddingServer(false);
    }
  };

  const handlePreview = async () => {
    try {
      const res = await apiFetch<NonNullable<typeof previewData>>('/api/deploy/preview', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setPreviewData(res);
      setPreviewOpen(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeploy = async () => {
    if (selectedIds.length === 0) {
      notify('error', '请至少选择一台目标服务器');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/deploy', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setFocusedNodeId(res.job.nodes?.[0]?.node_id || '');
      onJobStarted(res.job.id);
      notify('success', `已启动批量部署任务 (${selectedIds.length} 台服务器)`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryNode = async (jobId: string, nodeId: string) => {
    try {
      await apiFetch(`/api/jobs/${jobId}/nodes/${nodeId}/retry`, { method: 'POST' });
      notify('success', '已重新启动该节点部署');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleNode = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
        {/* Left: Target Node Selection (Defaults to Undeployed + Direct SSH Input) */}
        <div className="xl:col-span-4 bg-surface border border-line rounded-xl p-5 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">
              1. 选择待部署服务器 ({selectedIds.length})
            </h3>
            <button
              type="button"
              onClick={() => setAddServerOpen((v) => !v)}
              className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5" /> {addServerOpen ? '收起录入' : '录入未安装服务器'}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={showDeployedNodes}
                onChange={(e) => setShowDeployedNodes(e.target.checked)}
              />
              <span>显示已部署 ({deployedNodes.length})</span>
            </label>
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => setSelectedIds(undeployedNodes.map((n) => n.id))}
                className="text-brand-fg hover:underline"
              >
                全选待部署 ({undeployedNodes.length})
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-ink-muted hover:text-ink"
              >
                清空
              </button>
            </div>
          </div>

          {(addServerOpen || (undeployedNodes.length === 0 && !showDeployedNodes)) && (
            <div className="border border-brand/30 bg-subtle/50 rounded-lg p-3 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-ink inline-flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-brand-fg" /> 直接添加未安装服务器
                </span>
                <div className="inline-flex rounded-md bg-canvas border border-line p-0.5">
                  <button
                    type="button"
                    onClick={() => setAddServerTab('single')}
                    className={`px-2 py-0.5 rounded text-[11px] ${
                      addServerTab === 'single' ? 'bg-brand text-white' : 'text-ink-muted'
                    }`}
                  >
                    单台录入
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddServerTab('bulk')}
                    className={`px-2 py-0.5 rounded text-[11px] ${
                      addServerTab === 'bulk' ? 'bg-brand text-white' : 'text-ink-muted'
                    }`}
                  >
                    批量粘贴 SSH
                  </button>
                </div>
              </div>

              {addServerTab === 'single' ? (
                <form onSubmit={handleQuickAddSingle} className="space-y-2">
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      required
                      value={newHost}
                      onChange={(e) => setNewHost(e.target.value)}
                      placeholder="IP 或域名 *"
                      className={`col-span-2 ${INPUT_CLS} h-8 text-xs font-mono`}
                    />
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={newSshPort}
                      onChange={(e) => setNewSshPort(Number(e.target.value))}
                      placeholder="端口 22"
                      className={`${INPUT_CLS} h-8 text-xs font-mono`}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={newSshUser}
                      onChange={(e) => setNewSshUser(e.target.value)}
                      placeholder="用户名 (root)"
                      className={`${INPUT_CLS} h-8 text-xs font-mono`}
                    />
                    <input
                      type="password"
                      value={newSshPassword}
                      onChange={(e) => setNewSshPassword(e.target.value)}
                      placeholder="SSH 密码 *"
                      className={`${INPUT_CLS} h-8 text-xs`}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      value={newNodeName}
                      onChange={(e) => setNewNodeName(e.target.value)}
                      placeholder="节点别名（可选）"
                      className={`flex-1 ${INPUT_CLS} h-8 text-xs`}
                    />
                    <button
                      type="submit"
                      disabled={addingServer}
                      className={`px-3 h-8 shrink-0 text-xs ${BTN_PRIMARY}`}
                    >
                      {addingServer ? '添加中...' : '添加并勾选'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-2">
                  <textarea
                    rows={4}
                    value={bulkSshText}
                    onChange={(e) => setBulkSshText(e.target.value)}
                    placeholder={'每行一台，支持冒号/空格/CSV 分隔：\n192.168.1.10:22:root:YourSshPass\n192.168.1.11 22 root YourSshPass'}
                    className={`${TEXTAREA_CLS} font-mono text-[11px]`}
                  />
                  {bulkImportErrors.length > 0 && (
                    <div className="text-[11px] text-rose-500 space-y-0.5 max-h-20 overflow-y-auto">
                      {bulkImportErrors.map((er) => (
                        <div key={`${er.line}:${er.raw}`}>
                          第 {er.line} 行：{er.error}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={addingServer}
                      onClick={() => void handleQuickBulkImport()}
                      className={`px-3 py-1.5 text-xs ${BTN_PRIMARY}`}
                    >
                      {addingServer ? '导入中...' : '批量导入并勾选'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-2 flex-1 max-h-[380px] overflow-y-auto pr-1">
            {visibleNodes.length === 0 ? (
              <div className="py-8 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg space-y-1">
                <div>{nodes.length === 0 ? '尚未录入服务器，请在上方直接添加 SSH 机器' : '当前无未部署服务器'}</div>
                {deployedNodes.length > 0 && !showDeployedNodes && (
                  <button
                    type="button"
                    onClick={() => setShowDeployedNodes(true)}
                    className="text-brand-fg hover:underline"
                  >
                    查看 {deployedNodes.length} 台已部署节点（重装/覆盖）
                  </button>
                )}
              </div>
            ) : (
              visibleNodes.map((n) => {
                const checked = selectedIds.includes(n.id);
                return (
                  <label
                    key={n.id}
                    className={`flex items-center justify-between p-2.5 rounded-lg border cursor-pointer transition-colors ${
                      checked
                        ? 'bg-brand-soft border-brand/50'
                        : 'bg-subtle/60 border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleNode(n.id)}
                      />
                      <div className="min-w-0">
                        <div className="text-sm text-ink font-medium truncate">{n.name}</div>
                        <div className="text-xs text-ink-muted font-mono truncate">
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

        {/* Right: Deployment Configuration */}
        <div className="xl:col-span-8 bg-surface border border-line rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">2. 部署参数</h3>
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-1 rounded-md bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs font-medium">
                {deployMode === 'bundle' ? '离线包 (2容器)' : '源码构建 (2容器)'}
              </span>
              <div className="inline-flex rounded-lg bg-subtle p-1 border border-line text-xs">
                <button
                  type="button"
                  onClick={() => setDeployMode('bundle')}
                  className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                    deployMode === 'bundle' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  离线包 (推荐)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDeployMode('source');
                    if (gitBranch === 'hinln-v0.3.15') setGitBranch('main');
                  }}
                  className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                    deployMode === 'source' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  Git 源码
                </button>
              </div>
            </div>
          </div>

          {deployMode === 'bundle' ? (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-ink-muted flex items-center gap-1">
                      <Package className="w-3.5 h-3.5 text-brand-fg" />
                      离线部署包 (.tar.gz)
                    </label>
                    <div className="flex items-center gap-2">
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
                        className="text-brand-fg hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <Upload className="w-3 h-3" />
                        {uploadingBundle ? `上传中 ${uploadPct}%` : '上传新离线包 (.tar.gz)'}
                      </button>
                    </div>
                  </div>
                  <select
                    value={bundleFile}
                    onChange={(e) => {
                      const nextFile = e.target.value;
                      setBundleFile(nextFile);
                      const nextPresets = bundles.find((b) => b.filename === nextFile)?.armor_presets || [];
                      if (armorPreset && !nextPresets.some((p) => p.name === armorPreset)) {
                        setArmorPreset('');
                      }
                    }}
                    className={`${SELECT_CLS} font-mono text-xs`}
                  >
                    {bundles.length === 0 ? (
                      <option value="">暂无离线包，请先上传 ARTEX-*.tar.gz</option>
                    ) : (
                      bundles.map((b) => (
                        <option key={b.filename} value={b.filename}>
                          {b.filename} (v{b.version} · {(b.size_bytes / 1024 / 1024).toFixed(1)} MB)
                        </option>
                      ))
                    )}
                  </select>
                  {uploadingBundle && (
                    <div className="mt-1.5 w-full h-1.5 bg-subtle rounded-full overflow-hidden">
                      <div
                        className="h-full bg-brand transition-all duration-150"
                        style={{ width: `${uploadPct}%` }}
                      />
                    </div>
                  )}
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">运行时基础镜像</label>
                  <input
                    value={runtimeImage}
                    onChange={(e) => setRuntimeImage(e.target.value)}
                    placeholder="artex-fleet-runtime:v1"
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
                <div>
                  <label className="block text-ink-muted mb-1">
                    破甲预设（可选）
                  </label>
                  <select
                    value={armorPreset}
                    onChange={(e) => setArmorPreset(e.target.value)}
                    className={`${SELECT_CLS} text-xs`}
                  >
                    <option value="">不启用（默认）</option>
                    {availableArmorPresets.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name} ({p.chars.toLocaleString()} 字符)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="text-[11px] text-ink-muted leading-relaxed">
                  {availableArmorPresets.length > 0
                    ? `离线包含 ${availableArmorPresets.length} 套预设，均会导入节点供随时切换。`
                    : '该离线包无内置预设，默认关闭。'}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
              <div className="md:col-span-2">
                <label className="block text-ink-muted mb-1">Git 仓库地址</label>
                <input
                  value={gitRepo}
                  onChange={(e) => setGitRepo(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">分支 / Tag</label>
                <input
                  value={gitBranch}
                  onChange={(e) => setGitBranch(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">
                  私有仓库 Token{savedCustomGitTok ? '（已保存）' : ''}
                </label>
                <input
                  type="password"
                  value={gitToken}
                  onChange={(e) => setGitToken(e.target.value)}
                  placeholder={savedCustomGitTok ? '留空沿用已保存 Token' : '公开仓库留空'}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs pt-2 border-t border-line">
            <div>
              <label className="block text-ink-muted mb-1">目标安装目录</label>
              <input
                value={deployDir}
                onChange={(e) => setDeployDir(e.target.value)}
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
            <div>
              <label className="block text-ink-muted mb-1">ARTEX 绑定地址</label>
              <select
                value={bindAddr}
                onChange={(e) => setBindAddr(e.target.value)}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="127.0.0.1">127.0.0.1</option>
                <option value="0.0.0.0">0.0.0.0 (直连)</option>
              </select>
            </div>
            <div>
              <label className="block text-ink-muted mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={artexPort}
                onChange={(e) => setArtexPort(Number(e.target.value))}
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div>
              <label className="block text-ink-muted mb-1">并发机器数: {concurrency}</label>
              <div className="h-9 flex items-center">
                <input
                  type="range"
                  min={1}
                  max={10}
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                  className="w-full accent-brand"
                />
              </div>
            </div>
          </div>

          {/* Hardware Spec & Container Memory Quota */}
          <div className="pt-2 border-t border-line space-y-2.5 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
              <div>
                <label className="block text-ink-muted mb-1">
                  资源规格
                </label>
                <select
                  value={resourceProfile}
                  onChange={(e) => setResourceProfile(e.target.value as DeployResourceProfile)}
                  className={`${SELECT_CLS} text-xs`}
                >
                  <option value="4c8g">4C8G（默认 · 6.8G 内存 · 6 并发）</option>
                  <option value="2c4g">2C4G（3G 内存 · 3 并发）</option>
                  <option value="8c16g">8C16G（13G 内存 · 10 并发）</option>
                  <option value="unlimited">不限内存（默认 6 并发）</option>
                  <option value="custom">自定义</option>
                </select>
              </div>
              <div className="text-[11px] text-ink-muted leading-relaxed">
                {resourceProfile === '4c8g'
                  ? 'ARTEX 6963MB / PG 512MB，预留 ~1G 宿主机缓冲。'
                  : resourceProfile === '2c4g'
                    ? 'ARTEX 3072MB / PG 384MB，3 并发。'
                    : resourceProfile === '8c16g'
                      ? 'ARTEX 13312MB / PG 1024MB，10 并发。'
                      : resourceProfile === 'unlimited'
                        ? '不写入 mem_limit，适合独占宿主机。'
                        : '手动指定内存上限与并发数。'}
              </div>
            </div>
            {resourceProfile === 'custom' && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-subtle/50 border border-line rounded-lg p-3">
                <div>
                  <label className="block text-ink-muted mb-1">ARTEX 内存上限 (MB)</label>
                  <input
                    type="number"
                    min={512}
                    max={131072}
                    value={customArtexMemMb}
                    onChange={(e) => setCustomArtexMemMb(Number(e.target.value))}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">PostgreSQL 内存上限 (MB)</label>
                  <input
                    type="number"
                    min={128}
                    max={16384}
                    value={customPgMemMb}
                    onChange={(e) => setCustomPgMemMb(Number(e.target.value))}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className="block text-ink-muted mb-1">子机扫描并发数 (workers)</label>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    value={customWorkers}
                    onChange={(e) => setCustomWorkers(Number(e.target.value))}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Setup Password Policy */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs pt-2 border-t border-line">
            <div>
              <label className="block text-ink-muted mb-1">初始化密码</label>
              <select
                value={passwordMode}
                onChange={(e) => {
                  const nextMode = e.target.value as 'auto' | 'shared';
                  setPasswordMode(nextMode);
                  if (nextMode === 'shared' && !sharedPassword) {
                    setSharedPassword(generateStrongSharedPassword(20));
                  }
                }}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="shared">统一密码（推荐）</option>
                <option value="auto">每台随机 (20位)</option>
              </select>
            </div>
            {passwordMode === 'shared' ? (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-ink-muted">统一 ARTEX 密码 (≥12 位)</label>
                  <button
                    type="button"
                    onClick={() => setSharedPassword(generateStrongSharedPassword(20))}
                    className="text-brand-fg hover:underline inline-flex items-center gap-1"
                  >
                    <Dices className="w-3 h-3" /> 随机生成
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1">
                    <input
                      type={showSharedPw ? 'text' : 'password'}
                      value={sharedPassword}
                      onChange={(e) => setSharedPassword(e.target.value)}
                      placeholder="留空自动生成 20 位强密码"
                      className={`${INPUT_CLS} font-mono text-xs pr-8`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowSharedPw((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                      title={showSharedPw ? '隐藏密码' : '显示密码'}
                    >
                      {showSharedPw ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  {sharedPassword && <CopyButton text={sharedPassword} label="复制" />}
                </div>
              </div>
            ) : (
              <div className="flex flex-col justify-center gap-2 pt-4">
                <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoInstallDocker}
                    onChange={(e) => setAutoInstallDocker(e.target.checked)}
                  />
                  缺少 Docker 时自动非交互安装
                </label>
                <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncSkills}
                    onChange={(e) => setSyncSkills(e.target.checked)}
                  />
                  部署后同步本地 Skills 目录
                </label>
              </div>
            )}
          </div>

          {passwordMode === 'shared' && (
            <div className="flex flex-wrap gap-5 text-xs text-ink-secondary">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoInstallDocker}
                  onChange={(e) => setAutoInstallDocker(e.target.checked)}
                />
                缺少 Docker 时自动非交互安装
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncSkills}
                  onChange={(e) => setSyncSkills(e.target.checked)}
                />
                部署后同步本地 Skills 目录
              </label>
            </div>
          )}

          {/* Random URL Suffix Public Nginx Mapping */}
          <div className="pt-2 border-t border-line space-y-2.5 text-xs">
            <label className="flex items-center gap-2 text-ink font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={exposeNginxRandomPath}
                onChange={(e) => setExposeNginxRandomPath(e.target.checked)}
              />
              配置 Nginx 随机后缀公网入口（http://IP/后缀/）
            </label>
            {exposeNginxRandomPath && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pl-5">
                <div>
                  <label className="block text-ink-muted mb-1">Nginx 公网监听端口</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={nginxPort}
                    onChange={(e) => setNginxPort(Number(e.target.value))}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-ink-muted mb-1">
                    自定义后缀（留空自动生成）
                  </label>
                  <input
                    value={nginxPathPrefix}
                    onChange={(e) => setNginxPathPrefix(e.target.value)}
                    placeholder="留空自动生成，如 artex-a1b2c3"
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
              </div>
            )}
          </div>

          {/* License Activation Code (0.4.x auto-activate post setup) */}
          <div className="pt-2 border-t border-line space-y-1.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ink-muted flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-brand-fg" />
                授权码（部署后自动激活）
              </span>
              {hasSavedLicense ? (
                <span className="inline-flex items-center gap-2 text-[11px] px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300">
                  已加密保存 ({savedLicenseHint || '已保存'})
                  <button
                    type="button"
                    disabled={savingLicense}
                    onClick={() => void handleSaveDefaultLicense(true)}
                    className="text-rose-500 hover:underline disabled:opacity-50"
                  >
                    清除
                  </button>
                </span>
              ) : (
                <span className="text-[11px] text-amber-600 dark:text-amber-400">未配置默认授权码</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[260px]">
                <input
                  type={showLicenseCode ? 'text' : 'password'}
                  value={licenseCode}
                  onChange={(e) => setLicenseCode(e.target.value)}
                  placeholder={
                    hasSavedLicense
                      ? '留空使用已保存授权码，输入新码可覆盖'
                      : '粘贴 ARTEX-... 授权码'
                  }
                  className={`${INPUT_CLS} font-mono text-xs pr-8`}
                />
                <button
                  type="button"
                  onClick={() => setShowLicenseCode((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                  title={showLicenseCode ? '隐藏授权码' : '显示授权码'}
                >
                  {showLicenseCode ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <button
                type="button"
                disabled={savingLicense || !licenseCode.trim()}
                onClick={() => void handleSaveDefaultLicense(false)}
                className={`px-3 h-9 text-xs shrink-0 ${BTN_SECONDARY}`}
              >
                {savingLicense ? '保存中...' : '保存为默认'}
              </button>
            </div>
          </div>

          {/* Dedicated Multi-Select LLM Deployment Section */}
          <div className="pt-2 border-t border-line space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-ink-muted">
                部署后下发模型（可多选，已选 {llmTemplateIds.length}）
              </span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('llm')}
                  className="text-brand-fg hover:underline"
                >
                  管理模型 →
                </button>
              )}
            </div>
            {templates.length === 0 ? (
              <div className="px-3 py-2 rounded-lg bg-subtle border border-line text-ink-muted">
                暂无模型模板，请先前往「模型」添加。
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {templates.map((t) => {
                  const idx = llmTemplateIds.indexOf(t.id);
                  const active = idx >= 0;
                  return (
                    <button
                      type="button"
                      key={t.id}
                      onClick={() =>
                        setLlmTemplateIds((prev) =>
                          prev.includes(t.id) ? prev.filter((x) => x !== t.id) : [...prev, t.id],
                        )
                      }
                      className={`px-2.5 py-1 rounded-lg border transition-colors ${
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
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
            <div className="text-xs text-ink-muted">
              部署完成后即可直接派发任务。
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePreview}
                className={`px-3.5 py-2 text-sm flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <Eye className="w-4 h-4 text-sky-500" /> 预览生成配置
              </button>
              <button
                type="button"
                onClick={handleDeploy}
                disabled={submitting || selectedIds.length === 0}
                className={`px-5 py-2 text-sm flex items-center gap-2 ${BTN_PRIMARY}`}
              >
                <Play className="w-4 h-4" />
                {submitting ? '提交中...' : `开始批量部署 (${selectedIds.length} 台)`}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Live Deploy Monitor */}
      <div className="bg-surface border border-line rounded-xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <Terminal className="w-4 h-4 text-brand-fg" />
            <h3 className="text-sm font-semibold text-ink">实时部署监控与日志流</h3>
            {liveJob && <StatusBadge status={liveJob.status} />}
          </div>
          {jobs.length > 0 && (
            <select
              value={activeJobId || ''}
              onChange={(e) => e.target.value && onSelectJob(e.target.value)}
              className="h-8 px-3 bg-canvas border border-line rounded-lg text-xs text-ink"
            >
              <option value="">切换查看历史任务...</option>
              {jobs.slice(0, 20).map((j) => (
                <option key={j.id} value={j.id}>
                  [{j.kind}] {new Date(j.created_at).toLocaleString()} ({j.succeeded_nodes}/{j.total_nodes})
                </option>
              ))}
            </select>
          )}
        </div>

        {!liveJob ? (
          <div className="py-12 text-center text-sm text-ink-muted border border-dashed border-line rounded-lg">
            {jobs.length > 0
              ? '请从右上角下拉框选择历史任务，或在上方发起一次新的批量部署。'
              : '尚未发起任何部署任务，请在上方勾选服务器并点击「开始批量部署」。'}
          </div>
        ) : (
          <div className="space-y-4">
            {liveJob.kind === 'deploy' && (liveJob.nodes || []).some((n) => n.status === 'success') && (
              <div className="border border-emerald-500/30 bg-emerald-500/5 rounded-lg p-3.5 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                    部署凭据与入口汇总（登录用户名：ARTEX）
                  </span>
                  {passwordMode === 'shared' && sharedPassword && (
                    <div className="flex items-center gap-2">
                      <span className="text-ink-muted">统一密码：</span>
                      <code className="font-mono text-emerald-600 dark:text-emerald-300">
                        {showSharedPw ? sharedPassword : '••••••••••••••••'}
                      </code>
                      <CopyButton text={sharedPassword} label="复制统一密码" />
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {(liveJob.nodes || [])
                    .filter((jn) => jn.status === 'success')
                    .map((jn) => {
                      const liveNode = nodes.find((n) => n.id === jn.node_id);
                      const entryUrl = liveNode?.artex_url || '';
                      return (
                        <div
                          key={jn.node_id}
                          className="flex items-center justify-between gap-2 bg-surface border border-line rounded-md px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="font-medium text-ink truncate">{jn.node_name}</div>
                            {entryUrl ? (
                              <a
                                href={entryUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono text-brand-fg hover:underline inline-flex items-center gap-1 truncate max-w-[260px]"
                              >
                                {entryUrl} <ExternalLink className="w-3 h-3 shrink-0" />
                              </a>
                            ) : (
                              <span className="text-ink-muted">可通过 ArtexFleet 内嵌控制台或 SSH 隧道访问</span>
                            )}
                          </div>
                          {entryUrl && <CopyButton text={entryUrl} label="复制 URL" />}
                        </div>
                      );
                    })}
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-5 space-y-2.5 max-h-[460px] overflow-y-auto pr-1">
              {(liveJob.nodes || []).map((jn) => {
                const isFocused = focusedNode?.node_id === jn.node_id;
                return (
                  <div
                    key={jn.node_id}
                    onClick={() => setFocusedNodeId(jn.node_id)}
                    className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                      isFocused
                        ? 'bg-brand-soft border-brand/60'
                        : 'bg-subtle/60 border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-ink">{jn.node_name}</span>
                      <div className="flex items-center gap-2">
                        {jn.status === 'failed' && liveJob.kind === 'deploy' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRetryNode(liveJob.id, jn.node_id);
                            }}
                            className="px-2 py-0.5 text-[11px] bg-amber-500/20 text-amber-600 dark:text-amber-300 border border-amber-500/30 rounded flex items-center gap-1 hover:bg-amber-500/30"
                          >
                            <RotateCcw className="w-3 h-3" /> 重试
                          </button>
                        )}
                        <StatusBadge status={jn.status} />
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5 mt-2.5">
                      {jn.steps.map((s) => (
                        <span
                          key={s.key}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border ${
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

            <div className="lg:col-span-7 flex flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted mb-2">
                <span>
                  节点日志: <strong className="text-ink">{focusedNode?.node_name || '-'}</strong>
                  {focusedNode?.current_step ? ` · ${focusedNode.current_step}` : ''}
                </span>
                <div className="flex items-center gap-2">
                  <input
                    value={logFilter}
                    onChange={(e) => setLogFilter(e.target.value)}
                    placeholder="过滤日志..."
                    className="h-7 px-2 bg-canvas border border-line rounded-md text-xs text-ink w-32 focus:outline-none focus:border-brand"
                  />
                  <label className="flex items-center gap-1.5 cursor-pointer">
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
                className="flex-1 min-h-[340px] max-h-[460px] bg-terminal border border-line rounded-lg p-3.5 text-xs font-mono text-terminal-ink overflow-y-auto whitespace-pre-wrap"
              >
                {visibleLog || '等待日志输出...'}
              </pre>
            </div>
            </div>
          </div>
        )}
      </div>

      {/* Preview Modal */}
      <Modal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="部署配置文件预览（已脱敏）"
        subtitle={
          deployMode === 'bundle'
            ? '所有配置文件统一使用 LF 换行符，采用 0.4.x 本地离线包轻量 2 容器架构（自动校验并只读挂载离线包，部署后自动激活授权码）'
            : '所有配置文件统一使用 LF 换行符，采用 Git 源码构建轻量 2 容器架构（独立 pgdata_v03 数据卷，免 Setup token）'
        }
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
                  <h4 className="text-xs font-semibold text-ink-secondary">
                    artex-fleet.conf (Nginx 随机后缀公网反代预览)
                  </h4>
                  <CopyButton text={previewData.nginx_preview} label="复制 Nginx 配置" />
                </div>
                <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-amber-300 overflow-x-auto max-h-56">
                  {previewData.nginx_preview}
                </pre>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

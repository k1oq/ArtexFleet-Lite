import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Cpu,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Layers,
  Link2,
  MessageSquare,
  Moon,
  Network,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  Sliders,
  Sparkles,
  Sun,
  Terminal,
} from 'lucide-react';
import type { FleetEnabledModules, FleetUiMode, NavTab, NodePublic, TaskTemplateRecord } from '../types';
import { StatusBadge } from './StatusBadge';

export interface CommandItem {
  id: string;
  group: '导航' | '模板' | '节点' | '快捷操作';
  title: string;
  subtitle?: string;
  badge?: string;
  icon: React.FC<{ className?: string }>;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  theme: 'dark' | 'light';
  uiMode?: FleetUiMode;
  enabledModules?: FleetEnabledModules;
  onNavigate: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onEnterNodePanel: (node: NodePublic) => void;
  onOpenConsole: (node: NodePublic) => void;
  onDispatchWithTemplate: (templateId: string) => void;
  onSyncCluster: () => void;
  onCollectSessions: () => void;
  onOpenTunnels: () => void;
  onOpenSettings?: () => void;
  onToggleUiMode?: () => void;
  onToggleTheme: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  nodes,
  taskTemplates,
  theme,
  uiMode = 'simple',
  enabledModules,
  onNavigate,
  onOpenSession,
  onEnterNodePanel,
  onOpenConsole,
  onDispatchWithTemplate,
  onSyncCluster,
  onCollectSessions,
  onOpenTunnels,
  onOpenSettings,
  onToggleUiMode,
  onToggleTheme,
}) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const allItems = useMemo<CommandItem[]>(() => {
    const rawPages: CommandItem[] = [
      { id: 'nav:dashboard', group: '导航', title: '总览', subtitle: '节点状态与统计', icon: Layers, run: () => onNavigate('dashboard') },
      { id: 'nav:connect', group: '导航', title: '接入', subtitle: 'URL 直连与 SSH 纳管', icon: Link2, run: () => onNavigate('connect') },
      { id: 'nav:nodes', group: '导航', title: '节点', subtitle: '服务器与环境探测', icon: Server, run: () => onNavigate('nodes') },
      { id: 'nav:deploy', group: '导航', title: '部署', subtitle: '批量部署节点', icon: Terminal, run: () => onNavigate('deploy') },
      { id: 'nav:llm', group: '导航', title: '模型', subtitle: '模型模板与网关', icon: Cpu, run: () => onNavigate('llm') },
      { id: 'nav:ops', group: '导航', title: '运维', subtitle: '启停、技能同步与备份', icon: RefreshCw, run: () => onNavigate('ops') },
      { id: 'nav:templates', group: '导航', title: '模板', subtitle: '任务模板与附件', icon: FileText, run: () => onNavigate('templates') },
      { id: 'nav:kb', group: '导航', title: '知识库', subtitle: '主控 KB 审核、通用/事件分级与同步', icon: BookOpen, run: () => onNavigate('kb') },
      { id: 'nav:dispatch', group: '导航', title: '派发', subtitle: '队列循环与批量派发', icon: Layers, run: () => onNavigate('dispatch') },
      { id: 'nav:sessions', group: '导航', title: '会话', subtitle: '对话、战果与凭据', icon: MessageSquare, run: () => onNavigate('sessions') },
      { id: 'nav:reports', group: '导航', title: '报告', subtitle: '查看与导出报告', icon: FileSpreadsheet, run: () => onNavigate('reports') },
      { id: 'nav:command', group: '导航', title: '审批', subtitle: '拦截审批与模型状态', icon: RefreshCw, run: () => onNavigate('command') },
      { id: 'nav:cluster', group: '导航', title: '漏洞', subtitle: '漏洞汇总与任务控制', icon: Layers, run: () => onNavigate('cluster') },
      { id: 'nav:logs', group: '导航', title: '日志', subtitle: '操作、作业与容器日志', icon: ScrollText, run: () => onNavigate('logs') },
    ];
    const pages = enabledModules
      ? rawPages.filter((p) => {
          const k = p.id.replace('nav:', '');
          return k in enabledModules ? enabledModules[k as keyof FleetEnabledModules] !== false : true;
        })
      : rawPages;

    const quick: CommandItem[] = [
      { id: 'act:sync', group: '快捷操作', title: '同步集群数据', subtitle: '刷新任务、漏洞与待审批', icon: RefreshCw, run: onSyncCluster },
      { id: 'act:collect-sess', group: '快捷操作', title: '同步会话索引', subtitle: '拉取各节点任务会话状态', icon: MessageSquare, run: onCollectSessions },
      { id: 'act:tunnels', group: '快捷操作', title: 'SSH 隧道', subtitle: '查看活跃端口转发', icon: Network, run: onOpenTunnels },
      ...(onOpenSettings
        ? [
            {
              id: 'act:settings',
              group: '快捷操作' as const,
              title: '系统设置',
              subtitle: '模块开关、巡检与告警',
              icon: Settings,
              run: onOpenSettings,
            },
          ]
        : []),
      ...(onToggleUiMode
        ? [
            {
              id: 'act:ui-mode',
              group: '快捷操作' as const,
              title: uiMode === 'simple' ? '切至完整模式' : '切至精简模式',
              subtitle: uiMode === 'simple' ? '展开全部导航与高阶项' : '侧栏仅保留常用入口',
              icon: uiMode === 'simple' ? Sliders : Sparkles,
              run: onToggleUiMode,
            },
          ]
        : []),
      {
        id: 'act:theme',
        group: '快捷操作',
        title: theme === 'dark' ? '切至亮色' : '切至暗色',
        subtitle: '切换界面主题',
        icon: theme === 'dark' ? Sun : Moon,
        run: onToggleTheme,
      },
    ];

    const tpls: CommandItem[] = taskTemplates.map((tpl) => ({
      id: `tpl:${tpl.id}`,
      group: '模板',
      title: `派发 · ${tpl.name}`,
      subtitle: `${tpl.category || '未分类'} · 附件 ${tpl.attachments.length} · 规则 ${tpl.intercept_rules.length}`,
      icon: FileText,
      run: () => onDispatchWithTemplate(tpl.id),
    }));

    const nodeItems: CommandItem[] = nodes.flatMap((n) => [
      {
        id: `node-panel:${n.id}`,
        group: '节点',
        title: `子面板 · ${n.name}`,
        subtitle: `${n.host}:${n.artex_port}`,
        badge: n.status,
        icon: ExternalLink,
        run: () => onEnterNodePanel(n),
      },
      {
        id: `node-sess:${n.id}`,
        group: '节点',
        title: `会话 · ${n.name}`,
        subtitle: `${n.host}:${n.ssh_port}`,
        badge: n.status,
        icon: MessageSquare,
        run: () => onOpenSession(n.id),
      },
      {
        id: `node-console:${n.id}`,
        group: '节点',
        title: `隧道与密码 · ${n.name}`,
        subtitle: `${n.host}:${n.artex_port} (${n.access_mode === 'direct' ? '直连' : '隧道'})`,
        badge: n.status,
        icon: Server,
        run: () => onOpenConsole(n),
      },
    ]);

    return [...pages, ...quick, ...tpls, ...nodeItems];
  }, [
    nodes,
    taskTemplates,
    theme,
    uiMode,
    enabledModules,
    onNavigate,
    onOpenSession,
    onEnterNodePanel,
    onOpenConsole,
    onDispatchWithTemplate,
    onSyncCluster,
    onCollectSessions,
    onOpenTunnels,
    onOpenSettings,
    onToggleUiMode,
    onToggleTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems.slice(0, 18);
    return allItems
      .filter(
        (it) =>
          it.title.toLowerCase().includes(q) ||
          (it.subtitle || '').toLowerCase().includes(q) ||
          it.group.toLowerCase().includes(q),
      )
      .slice(0, 24);
  }, [allItems, query]);

  useEffect(() => {
    if (activeIdx >= filtered.length) setActiveIdx(0);
  }, [filtered.length, activeIdx]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((i) => (i + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      e.preventDefault();
      filtered[activeIdx].run();
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-start justify-center pt-[12vh] px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="w-full max-w-xl bg-surface border border-line-strong rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-line">
          <Search className="w-4 h-4 text-ink-muted shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="搜索页面、节点、模板或命令..."
            className="w-full bg-transparent text-sm text-ink placeholder:text-ink-muted focus:outline-none"
          />
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-subtle border border-line text-ink-muted">
            ESC
          </kbd>
        </div>

        <div className="max-h-[58vh] overflow-y-auto p-2 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-muted">未找到匹配项</div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === activeIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`w-full text-left px-3 py-2 rounded-lg flex items-center justify-between gap-3 transition-colors ${
                    isSelected ? 'bg-brand-soft text-ink' : 'hover:bg-subtle text-ink-secondary'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <Icon className={`w-4 h-4 shrink-0 ${isSelected ? 'text-brand-fg' : 'text-ink-muted'}`} />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-ink truncate">{item.title}</div>
                      {item.subtitle && (
                        <div className="text-[11px] text-ink-muted truncate">{item.subtitle}</div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {item.badge && <StatusBadge status={item.badge} />}
                    <span className="text-[10px] text-ink-muted">{item.group}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-line bg-subtle/50 flex items-center justify-between text-[11px] text-ink-muted">
          <span>↑↓ 选择 · Enter 执行</span>
          <span>Ctrl + K 随时呼出</span>
        </div>
      </div>
    </div>
  );
};

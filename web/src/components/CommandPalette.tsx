import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CornerDownLeft,
  Cpu,
  ExternalLink,
  FileText,
  Link2,
  MessageSquare,
  Moon,
  Network,
  RefreshCw,
  ScrollText,
  Search,
  Send,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  Zap,
} from 'lucide-react';
import type { NavTab, NodePublic, TaskTemplateRecord } from '../types';
import type { SettingsCategory } from './FleetSettingsModal';
import { APPLE_TINTS, AppleIconBadge, AppleKbd, registerTopEscapeHandler } from './AppleKit';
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

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  theme: 'dark' | 'light';
  pendingCount?: number;
  tunnelsCount?: number;
  onNavigate: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onEnterNodePanel: (node: NodePublic) => void;
  onOpenConsole: (node: NodePublic) => void;
  onDispatchWithTemplate: (templateId: string) => void;
  onSyncCluster: () => void;
  onCollectSessions: () => void;
  onOpenTunnels: () => void;
  onOpenApprovals?: () => void;
  onOpenSettings?: (category?: SettingsCategory) => void;
  onToggleTheme: () => void;
}

/** Display order + tile tint for each Spotlight section. */
const GROUP_ORDER: Array<CommandItem['group']> = ['导航', '快捷操作', '节点', '模板'];
const GROUP_TINT: Record<CommandItem['group'], string> = {
  导航: APPLE_TINTS.blue,
  快捷操作: APPLE_TINTS.graphite,
  节点: APPLE_TINTS.green,
  模板: APPLE_TINTS.indigo,
};

/**
 * Spotlight-style command palette (search-fields.md, searching.md).
 * Floating functional layer → Liquid Glass; results grouped by section with
 * quiet headers; keyboard selection uses the macOS accent selection highlight.
 */
export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  nodes,
  taskTemplates,
  theme,
  pendingCount = 0,
  tunnelsCount = 0,
  onNavigate,
  onOpenSession,
  onEnterNodePanel,
  onOpenConsole,
  onDispatchWithTemplate,
  onSyncCluster,
  onCollectSessions,
  onOpenTunnels,
  onOpenApprovals,
  onOpenSettings,
  onToggleTheme,
}) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const unregisterEsc = registerTopEscapeHandler(() => onCloseRef.current());
    return () => {
      window.clearTimeout(timer);
      unregisterEsc();
    };
  }, [open]);

  const allItems = useMemo<CommandItem[]>(() => {
    const pages: CommandItem[] = [
      { id: 'nav:sessions', group: '导航', title: '会话', subtitle: '对话、凭据、账号池与 Slack', icon: MessageSquare, run: () => onNavigate('sessions') },
      { id: 'nav:dispatch', group: '导航', title: '派发', subtitle: '上传资产清单与空闲自动满载循环', icon: Send, run: () => onNavigate('dispatch') },
      { id: 'nav:templates', group: '导航', title: '管理模板', subtitle: '任务模板与附件管理', icon: FileText, run: () => onNavigate('templates') },
      { id: 'nav:nodes', group: '导航', title: '节点', subtitle: '服务器、接入部署与运维', icon: Server, run: () => onNavigate('nodes') },
      { id: 'nav:llm', group: '导航', title: '模型', subtitle: '工作模型与网关接入', icon: Cpu, run: () => onNavigate('llm') },
      { id: 'nav:probe', group: '导航', title: '验活模型', subtitle: '各平台自动验活目标模型', icon: Zap, run: () => onNavigate('probe') },
    ];

    const quick: CommandItem[] = [
      ...(onOpenApprovals
        ? [
            {
              id: 'act:approvals',
              group: '快捷操作' as const,
              title: '待审批',
              subtitle: pendingCount > 0 ? `${pendingCount} 项工具拦截或扩域等待确认` : '查看审批与扩域请求',
              badge: pendingCount > 0 ? String(pendingCount) : undefined,
              icon: ShieldCheck,
              run: onOpenApprovals,
            },
          ]
        : []),
      {
        id: 'act:add-node',
        group: '快捷操作',
        title: '添加 / 部署节点',
        subtitle: 'URL 直连纳管或 SSH 一键部署',
        icon: Link2,
        run: () => onNavigate('connect'),
      },
      { id: 'act:sync', group: '快捷操作', title: '同步集群数据', subtitle: '刷新节点状态、任务与待审批', icon: RefreshCw, run: onSyncCluster },
      { id: 'act:collect-sess', group: '快捷操作', title: '同步会话索引', subtitle: '拉取各节点任务会话状态', icon: MessageSquare, run: onCollectSessions },
      {
        id: 'act:tunnels',
        group: '快捷操作',
        title: 'SSH 隧道',
        subtitle: '查看与管理活跃端口转发',
        badge: tunnelsCount > 0 ? String(tunnelsCount) : undefined,
        icon: Network,
        run: onOpenTunnels,
      },
      ...(onOpenSettings
        ? [
            {
              id: 'act:settings',
              group: '快捷操作' as const,
              title: '系统设置',
              subtitle: '通用、巡检审批、知识库与日志',
              icon: Settings,
              run: () => onOpenSettings('general'),
            },
            {
              id: 'act:patrol',
              group: '快捷操作' as const,
              title: '巡检与审批策略',
              subtitle: '定时巡检、自动审批与守卫配置',
              icon: ShieldCheck,
              run: () => onOpenSettings('patrol'),
            },
            {
              id: 'act:kb',
              group: '快捷操作' as const,
              title: '知识库',
              subtitle: '系统设置 → 知识库条目与同步',
              icon: BookOpen,
              run: () => onOpenSettings('kb'),
            },
            {
              id: 'act:logs',
              group: '快捷操作' as const,
              title: '操作日志',
              subtitle: '系统设置 → 操作事件与批量作业',
              icon: ScrollText,
              run: () => onOpenSettings('logs'),
            },
          ]
        : []),
      {
        id: 'act:theme',
        group: '快捷操作',
        title: theme === 'dark' ? '切至浅色' : '切至深色',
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
    pendingCount,
    tunnelsCount,
    onNavigate,
    onOpenSession,
    onEnterNodePanel,
    onOpenConsole,
    onDispatchWithTemplate,
    onSyncCluster,
    onCollectSessions,
    onOpenTunnels,
    onOpenApprovals,
    onOpenSettings,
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

  /** Results bucketed by section, with a flat index for keyboard navigation. */
  const sections = useMemo(() => {
    const buckets = new Map<CommandItem['group'], CommandItem[]>();
    for (const it of filtered) {
      const arr = buckets.get(it.group) || [];
      arr.push(it);
      buckets.set(it.group, arr);
    }
    let flat = 0;
    return GROUP_ORDER.filter((g) => buckets.has(g)).map((g) => ({
      group: g,
      items: (buckets.get(g) || []).map((item) => ({ item, index: flat++ })),
    }));
  }, [filtered]);

  const ordered = useMemo(() => sections.flatMap((s) => s.items.map((x) => x.item)), [sections]);

  useEffect(() => {
    if (activeIdx >= ordered.length) setActiveIdx(0);
  }, [ordered.length, activeIdx]);

  // Keep the keyboard selection visible (macOS Spotlight behaviour).
  useEffect(() => {
    if (!open) return;
    itemRefs.current.get(activeIdx)?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  if (!open) return null;

  const runItem = (item: CommandItem | undefined) => {
    if (!item) return;
    item.run();
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (ordered.length > 0) setActiveIdx((i) => (i + 1) % ordered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (ordered.length > 0) setActiveIdx((i) => (i - 1 + ordered.length) % ordered.length);
    } else if (e.key === 'Enter' && ordered[activeIdx]) {
      e.preventDefault();
      runItem(ordered[activeIdx]);
    }
  };

  const activeItem = ordered[activeIdx];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/15 dark:bg-black/45 flex items-start justify-center pt-[14vh] px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快速搜索"
        className="w-full max-w-[640px] apple-glass-floating rounded-[22px] overflow-hidden flex flex-col apple-pop-in"
      >
        {/* Spotlight field */}
        <div className="flex items-center gap-3 px-5 h-[58px]">
          <Search className="w-[22px] h-[22px] text-ink-muted shrink-0" strokeWidth={2.2} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            role="combobox"
            aria-expanded="true"
            aria-controls="spotlight-results"
            aria-activedescendant={activeItem ? `spotlight-${activeItem.id}` : undefined}
            placeholder="搜索页面、节点、模板或命令"
            className="w-full bg-transparent text-[20px] leading-7 font-normal tracking-[-0.01em] text-ink placeholder:text-ink-muted focus:outline-none"
          />
          <AppleKbd className="shrink-0">esc</AppleKbd>
        </div>

        {/* Results */}
        <div
          ref={listRef}
          id="spotlight-results"
          role="listbox"
          className="max-h-[min(58vh,520px)] overflow-y-auto apple-hairline-t px-2 pb-2"
        >
          {ordered.length === 0 ? (
            <div className="py-12 text-center">
              <div className="text-[13px] font-medium text-ink">没有结果</div>
              <div className="mt-1 text-[12px] text-ink-muted">换个关键词试试，例如节点名、主机或模板名。</div>
            </div>
          ) : (
            sections.map((section) => (
              <div key={section.group} role="group" aria-label={section.group} className="pt-2">
                <div className="px-3 pt-1 pb-1 text-[11.5px] font-semibold text-ink-muted tracking-[0.01em]">
                  {section.group}
                </div>
                {section.items.map(({ item, index }) => {
                  const Icon = item.icon;
                  const isSelected = index === activeIdx;
                  return (
                    <button
                      key={item.id}
                      id={`spotlight-${item.id}`}
                      ref={(el) => {
                        if (el) itemRefs.current.set(index, el);
                        else itemRefs.current.delete(index);
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onMouseMove={() => {
                        if (activeIdx !== index) setActiveIdx(index);
                      }}
                      onClick={() => runItem(item)}
                      className={`w-full text-left h-[46px] px-2.5 rounded-[10px] flex items-center justify-between gap-3 focus:outline-none ${
                        isSelected ? 'bg-selection text-white' : 'text-ink'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <AppleIconBadge icon={Icon} color={GROUP_TINT[item.group]} size="sm" />
                        <div className="min-w-0">
                          <div
                            className={`text-[13.5px] leading-[18px] font-medium truncate ${
                              isSelected ? 'text-white' : 'text-ink'
                            }`}
                          >
                            {item.title}
                          </div>
                          {item.subtitle && (
                            <div
                              className={`text-[11.5px] leading-[15px] truncate ${
                                isSelected ? 'text-white/90' : 'text-ink-muted'
                              }`}
                            >
                              {item.subtitle}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {item.badge &&
                          (isSelected ? (
                            <span className="h-5 px-2 inline-flex items-center rounded-full bg-white/20 text-white text-[11px] font-medium tabular-nums">
                              {item.badge}
                            </span>
                          ) : (
                            <StatusBadge status={item.badge} />
                          ))}
                        <span
                          aria-hidden="true"
                          className={`w-5 inline-flex justify-center ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                        >
                          <CornerDownLeft className="w-3.5 h-3.5 text-white/90" strokeWidth={2.4} />
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {/* Hint bar */}
        <div className="px-5 h-9 apple-hairline-t flex items-center justify-between text-[11.5px] text-ink-muted">
          <span className="flex items-center gap-1.5">
            <AppleKbd>↑</AppleKbd>
            <AppleKbd>↓</AppleKbd>
            <span className="ml-0.5">选择</span>
            <AppleKbd className="ml-2">↩</AppleKbd>
            <span className="ml-0.5">打开</span>
          </span>
          <span className="flex items-center gap-1.5">
            <AppleKbd>⌘</AppleKbd>
            <AppleKbd>K</AppleKbd>
            <span className="ml-0.5">随时呼出</span>
          </span>
        </div>
      </div>
    </div>
  );
};

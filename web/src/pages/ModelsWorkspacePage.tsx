import React, { useEffect, useState } from 'react';
import { Activity, Cpu } from 'lucide-react';
import { AppleSegmented } from '../components/AppleKit';
import type { LLMTemplatePublic, NodePublic } from '../types';
import { LLMHubPage } from './LLMHubPage';
import { ProbeModelsPage } from './ProbeModelsPage';

export type ModelsWorkspaceTab = 'work' | 'probe';

export interface ModelsWorkspacePageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  initialTab?: ModelsWorkspaceTab;
  tabSignal?: number;
  onTabChange?: (tab: ModelsWorkspaceTab) => void;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const ModelsWorkspacePage: React.FC<ModelsWorkspacePageProps> = ({
  nodes,
  templates,
  initialTab = 'work',
  tabSignal,
  onTabChange,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const [tab, setTab] = useState<ModelsWorkspaceTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, tabSignal]);

  const handleTabChange = (next: ModelsWorkspaceTab) => {
    setTab(next);
    onTabChange?.(next);
  };

  return (
    <div className="space-y-5 sc-enter">
      {/* Scope switcher (segmented-controls.md) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <AppleSegmented
          value={tab}
          onChange={handleTabChange}
          ariaLabel="模型工作区切换"
          options={[
            { value: 'work', label: '工作模型', badge: templates.length, icon: Cpu },
            { value: 'probe', label: '验活模型', icon: Activity },
          ]}
        />
        <p className="hidden md:block text-[12px] text-ink-muted">
          {tab === 'work' ? '节点任务实际调用的模型与网关' : '各平台自动验活时使用的目标模型'}
        </p>
      </div>

      <div className={tab === 'work' ? '' : 'hidden'} aria-hidden={tab !== 'work'}>
        <LLMHubPage
          embedded
          nodes={nodes}
          templates={templates}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          notify={notify}
        />
      </div>
      <div className={tab === 'probe' ? '' : 'hidden'} aria-hidden={tab !== 'probe'}>
        <ProbeModelsPage embedded notify={notify} />
      </div>
    </div>
  );
};

import fs from 'node:fs';
import path from 'node:path';
import type { ArtexClient, RemoteKBEntry } from './artex-client.js';
import type { FleetDB } from './db.js';
import type {
  FleetKBEntry,
  KBClusterDeleteResult,
  KBReviewStatus,
  KBScopeType,
  KBSyncMode,
  KBSyncNodeSummary,
  KBSyncRunSummary,
  NodePublic,
} from './types.js';

const KB_PREF_KEY_RE = /sk-(?:proj-|ant-|or-v1-|live_|test_)[A-Za-z0-9_-]{16,}/g;
const KB_BARE_SK_RE = /\bsk-[A-Za-z0-9]{32,}\b/g;
const KB_GOOGLE_AI_RE = /AIzaSy[0-9A-Za-z_-]{25,}/;
const KB_AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;
const KB_GH_TOK_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/;
const KB_SLACK_TOK_RE = /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/;
const KB_PEM_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;
const KB_GCP_KEY_RE = /"private_key"\s*:\s*"-----BEGIN/;

function isLikelyPlaceholderSecret(tok: string): boolean {
  const low = tok.toLowerCase();
  for (const marker of ['xxxx', 'your', 'example', 'placeholder', 'sample', 'dummy', 'redacted', '<']) {
    if (low.includes(marker)) return true;
  }
  if (low.length >= 20) {
    const counts = new Map<string, number>();
    for (const ch of low) {
      const next = (counts.get(ch) || 0) + 1;
      counts.set(ch, next);
      if (next >= 16) return true;
    }
  }
  return false;
}

export function checkKBNoSecrets(...fields: Array<string | undefined | null>): string | null {
  for (const raw of fields) {
    const s = String(raw || '').trim();
    if (!s) continue;
    for (const m of s.match(KB_PREF_KEY_RE) || []) {
      if (!isLikelyPlaceholderSecret(m)) {
        return '知识库禁止写入真实敏感凭据（检测到 sk-* 密钥模式），请脱敏为 <API_KEY> 后重试';
      }
    }
    for (const m of s.match(KB_BARE_SK_RE) || []) {
      if (!isLikelyPlaceholderSecret(m)) {
        return '知识库禁止写入真实敏感凭据（检测到 sk-* 密钥模式），请脱敏为 <API_KEY> 后重试';
      }
    }
    const g = s.match(KB_GOOGLE_AI_RE)?.[0];
    if (g && !isLikelyPlaceholderSecret(g)) {
      return '知识库禁止写入真实 Google API Key（AIzaSy*），请替换为 <GOOGLE_API_KEY>';
    }
    const aws = s.match(KB_AWS_KEY_RE)?.[0];
    if (aws && !isLikelyPlaceholderSecret(aws)) {
      return '知识库禁止写入真实 AWS Access Key（AKIA*/ASIA*），请替换为 <AWS_ACCESS_KEY_ID>';
    }
    const gh = s.match(KB_GH_TOK_RE)?.[0];
    if (gh && !isLikelyPlaceholderSecret(gh)) {
      return '知识库禁止写入真实 GitHub Token，请替换为 <GITHUB_TOKEN>';
    }
    const sl = s.match(KB_SLACK_TOK_RE)?.[0];
    if (sl && !isLikelyPlaceholderSecret(sl)) {
      return '知识库禁止写入真实 Slack Token，请替换为 <SLACK_TOKEN>';
    }
    if (KB_PEM_KEY_RE.test(s) || KB_GCP_KEY_RE.test(s)) {
      return '知识库禁止写入真实私钥 PEM 内容，请替换为 <PRIVATE_KEY>';
    }
  }
  return null;
}

export function normalizeKBSlugCode(code: string | undefined, component: string | undefined, title: string): string {
  const rawBase = (code || '').trim() || [component?.trim(), title.trim()].filter(Boolean).join('-');
  const lowered = rawBase.toLowerCase();
  let out = '';
  let prevDash = false;
  let count = 0;
  for (const ch of lowered) {
    if (count >= 80) break;
    if (/[\p{L}\p{N}_]/u.test(ch)) {
      out += ch;
      prevDash = false;
      count++;
      continue;
    }
    if (!prevDash && out.length > 0) {
      out += '-';
      prevDash = true;
      count++;
    }
  }
  const trimmed = out.replace(/^[-_]+|[-_]+$/g, '');
  return trimmed || `kb-${Buffer.from(`${component || ''}\0${title}`).toString('hex').slice(0, 12)}`;
}

/**
 * Strip node-local finding/KB numeric cross-references (#956, (见 #70 positive), etc.)
 * before centralizing and broadcasting to other nodes.
 */
export function cleanKBInternalRefs(text: string): string {
  return String(text || '')
    .replace(/^\s*#\d{2,5}\s*的\s*/g, '')
    .replace(/\s*[（(]\s*(?:见|see|ref)?\s*#?\d+(?:\s*(?:positive|negative|context))?\s*[)）]/gi, '')
    .replace(/(?<![\w/])(?:见|详见)\s*#\d{1,5}\b/gi, '')
    .trim();
}

const INCIDENT_REGEX_RULES: Array<[RegExp, string]> = [
  [/nginx-websocket-tunnel|弃用\s*WS\s*隧道|反代隧道节点识别/i, '单目标废弃反代隧道特征'],
  [/AndroidTV-ODM|Android TV ODM|CVTE\/MediaTek MT9255|Amlogic/i, '特定厂商 ODM 设备个例'],
  [/KeyMaker|keymaker\.<tenant>/i, '定制化 Fork(KeyMaker) 单站点打法'],
  [/自建成员门户|AI\s*合作社|共享开发机端口型.*作品集|WordPress 营销店止损/i, '单一业务站点个性案例'],
  [/面试\/HR SaaS|generate_management_token/i, '单目标业务端点个案'],
  [/SumUp Checkout|VAST\/广告校验器|advert|degoog/i, '单站点小众业务系统案例'],
  [/TrailBase|Concrete5|open\.bot|OpenBot|gpteng|GPT Engineer|Awan|GEOHUB/i, '小众/特定闭源系统单点案例'],
  [/PHP\s*图像生成后端|generate\.php\/health\.php|Express\+Firestore/i, '单目标定制后端接口特征'],
  [/老主机空壳|staging\s*主机开放注册|UAT\/staging SaaS/i, '单目标测试环境迁移/个案'],
  [/畸形\/伪造 XLSX|2003 can't connect|OCR\/LLM triage|lead\/表单写端点|"Good\/504"|双引号\/反斜杠统一\s*500/i, '单站点表单/业务报错个案'],
  [/自建\s*STS\s*临时凭据|临时凭据服务\(STS\)|自建\s*AI\s*聊天(?:平台|API)|自建\s*Laravel\s*OAuth2\+MCP/i, '定制自建服务单点架构'],
  [/只泄露开发者\s*first name|不索引仓库名\/用户名|同名 org 可能是另一家公司/i, 'OSINT 窄场景边界笔记'],
  [/自定义\s*Altcha|同机\s*MySQL\s*3306|APKPure\s*直链下载.*Flutter APK/i, '特定目标组合环境个案'],
  [/时序侧信道(?:用户枚举|被\s*jitter)/i, '单次版本细节纠偏/窄场景'],
  [
    /\b(?:wordpress|limit\s*login\s*attempts|roundcube|sftpgo|glitchtip|humanguard|coturn|ruoyi|faveo|glpi|plesk|centos\s*web\s*panel|cwp|braze|chatwoot|metabase|aws[- ]cognito|azure\s*app\s*service|grpc[- ]gateway|nats)\b/i,
    '偏离 LLM 凭据收割主线的传统 Web/邮件/CMS/运维杂项，仅留子机本地',
  ],
];

const GENERIC_STACK_RE =
  /\b(?:n8n|flowise|litellm|dify|open[- ]webui|langfuse|langflow|librechat|anythingllm|ragflow|fastgpt|maxkb|one[- ]api|new[- ]api|lobechat|nextchat|vllm|ollama|lm\s*studio|mlflow|comfyui|jupyter|ray|gradio|streamlit|chroma|qdrant|weaviate|milvus|windmill|codex\s*cli|claude\s*code|gemini\s*live|vertex\s*ai|bedrock|azure\s*openai|openrouter|anthropic|mcp|supabase|supavisor|postgrest|firebase|firestore|appwrite|authentik|keycloak|auth0|coolify|portainer|traefik|harbor|docker[- ]registry|kubernetes|kubelet|hashicorp\s*vault|consul|nacos|apollo|gitea|forgejo|gitlab|github|gmail[- ]imap|google\s*oauth|s3[- ]bucket|wasabi\s*s3|aws\s*s3|imds|cloudflare|render|spa\s*fallback|spa\s*兜底|git[- ]exposure|sourcemap|ai[- ]labyrinth|nepenthes)\b/i;

const GENERIC_AI_HONEYPOT_RE = /(?:蜜罐|honeypot|tarpit|诱捕)/i;

export function classifyKBScopeType(entry: {
  title: string;
  component?: string;
  cve?: string;
  summary?: string;
  content?: string;
  tags?: string[];
  verified?: boolean;
}): { scope_type: KBScopeType; scope_reason: string } {
  const haystack = `${entry.component || ''} ${entry.title || ''} ${entry.summary || ''} ${(entry.tags || []).join(' ')}`;
  for (const [rx, reason] of INCIDENT_REGEX_RULES) {
    if (rx.test(haystack)) {
      return { scope_type: 'incident', scope_reason: reason };
    }
  }
  if (GENERIC_STACK_RE.test(haystack)) {
    return { scope_type: 'generic', scope_reason: '匹配 AI 平台/LLM 网关/云与容器基建/代码凭据通用栈' };
  }
  if (GENERIC_AI_HONEYPOT_RE.test(haystack)) {
    return { scope_type: 'generic', scope_reason: '通用蜜罐/Tarpit 诱捕识别与止损判据' };
  }
  if ((entry.cve || '').trim()) {
    return { scope_type: 'generic', scope_reason: `含明确 CVE (${entry.cve!.trim()}) 的通用打法/判据` };
  }
  return { scope_type: 'incident', scope_reason: '未命中 LLM/云凭据核心通用组件栈，归类为事件型留子机本地' };
}

function isNodeSyncCandidate(node: NodePublic): boolean {
  return (
    node.status === 'running' ||
    node.artex_initialized ||
    node.has_artex_password ||
    node.has_artex_jwt
  );
}

export class FleetKBSyncService {
  private readonly db: FleetDB;
  private readonly artexClient: ArtexClient;
  private activeSync: Promise<KBSyncRunSummary> | null = null;

  constructor(db: FleetDB, artexClient: ArtexClient) {
    this.db = db;
    this.artexClient = artexClient;
  }

  async syncCluster(opts: {
    action?: 'sync' | 'pull' | 'push';
    modeOverride?: KBSyncMode;
    trigger: 'scheduler' | 'manual';
    nodeIds?: string[];
    includeIncidents?: boolean;
  }): Promise<KBSyncRunSummary> {
    if (this.activeSync) {
      return this.activeSync;
    }
    this.activeSync = this.runSyncInternal(opts).finally(() => {
      this.activeSync = null;
    });
    return this.activeSync;
  }

  private async runSyncInternal(opts: {
    action?: 'sync' | 'pull' | 'push';
    modeOverride?: KBSyncMode;
    trigger: 'scheduler' | 'manual';
    nodeIds?: string[];
    includeIncidents?: boolean;
  }): Promise<KBSyncRunSummary> {
    const action = opts.action || 'sync';
    const settings = this.db.getFleetSettings();
    const effectiveMode: KBSyncMode = opts.modeOverride ?? settings.kb_sync?.mode ?? 'off';
    const allNodes = this.db.listNodes().filter(isNodeSyncCandidate);
    const nodes = opts.nodeIds?.length
      ? allNodes.filter((n) => opts.nodeIds!.includes(n.id))
      : allNodes;

    const syncedAt = new Date().toISOString();
    let pulledTotal = 0;
    let skippedIncidents = 0;
    let newEntries = 0;
    let autoApproved = 0;
    let queuedPending = 0;
    let pushedTotal = 0;
    let tombstonesDeleted = 0;

    const nodeSummaryMap = new Map<string, KBSyncNodeSummary>();
    const remoteByNodeId = new Map<string, Map<string, RemoteKBEntry>>();

    await Promise.all(
      nodes.map(async (node) => {
        const sum: KBSyncNodeSummary = {
          node_id: node.id,
          node_name: node.name,
          ok: true,
          supported: false,
          pulled: 0,
          skipped_incidents: 0,
          new_entries: 0,
          updated_entries: 0,
          pushed: 0,
          deleted_on_node: 0,
        };
        try {
          const listRes = await this.artexClient.listKBEntries(node);
          sum.supported = listRes.supported;
          if (!listRes.supported) {
            nodeSummaryMap.set(node.id, sum);
            return;
          }
          const remoteMap = new Map<string, RemoteKBEntry>();
          for (const item of listRes.items) {
            if (!item.code) continue;
            remoteMap.set(item.code.trim().toLowerCase(), item);
          }
          remoteByNodeId.set(node.id, remoteMap);

          if (action === 'sync' || action === 'pull') {
            for (const item of listRes.items) {
              const code = (item.code || '').trim().toLowerCase();
              if (!code) continue;
              const src = (item.source || '').trim().toLowerCase();
              if (src === 'seed') continue;

              if (src === 'fleet-sync') {
                const existing = this.db.getFleetKBEntry(code);
                if (existing && existing.review_status !== 'deleted') {
                  const nextHits = Math.max(existing.hit_count, Number(item.hit_count || 0));
                  const nextSynced = Array.from(new Set([...existing.synced_nodes, node.name]));
                  if (nextHits !== existing.hit_count || nextSynced.length !== existing.synced_nodes.length) {
                    this.db.upsertFleetKBEntry({
                      code,
                      title: existing.title,
                      hit_count: nextHits,
                      synced_nodes: nextSynced,
                      preserve_manual_review: true,
                    });
                    sum.updated_entries++;
                  }
                }
                continue;
              }

              const existing = this.db.getFleetKBEntry(code);
              if (existing && existing.review_status === 'deleted') {
                continue;
              }

              const cleanTitle = cleanKBInternalRefs(item.title || '');
              const cleanSummary = cleanKBInternalRefs(item.summary || '');
              const cleanContent = cleanKBInternalRefs(item.content || '');
              const cleanUsage = cleanKBInternalRefs(item.usage || '');

              const secretErr = checkKBNoSecrets(
                cleanTitle,
                item.component,
                item.cve,
                cleanSummary,
                cleanUsage,
                cleanContent,
                (item.tags || []).join(','),
              );
              if (secretErr) {
                // Safety fallback: skip un-sanitized agent writes
                continue;
              }

              const scope = classifyKBScopeType({
                title: cleanTitle,
                component: item.component,
                cve: item.cve,
                summary: cleanSummary,
                content: cleanContent,
                tags: item.tags,
                verified: item.verified,
              });

              const curatedInMaster = Boolean(
                existing &&
                  (existing.scope_type === 'generic' ||
                    existing.review_status === 'approved' ||
                    existing.review_status === 'rejected' ||
                    existing.source === 'manual'),
              );
              const effectiveScopeType: KBScopeType = curatedInMaster ? existing!.scope_type : scope.scope_type;
              if (effectiveScopeType === 'incident' && !opts.includeIncidents) {
                skippedIncidents++;
                sum.skipped_incidents++;
                continue;
              }

              pulledTotal++;
              sum.pulled++;

              let initialStatus: KBReviewStatus = 'pending';
              if (effectiveMode === 'semi_auto') {
                if (effectiveScopeType === 'generic' && item.verified && item.polarity === 'positive') {
                  initialStatus = 'approved';
                }
              } else if (effectiveMode === 'full_auto') {
                if (effectiveScopeType === 'generic') {
                  initialStatus = 'approved';
                }
              }

              const upsertRes = this.db.upsertFleetKBEntry({
                code,
                title: cleanTitle || item.title,
                component: item.component,
                category: item.category,
                polarity: item.polarity,
                kind: item.kind,
                severity: item.severity,
                tags: item.tags,
                cve: item.cve,
                summary: cleanSummary,
                usage: cleanUsage,
                content: cleanContent,
                verified: Boolean(item.verified),
                scope_type: effectiveScopeType,
                scope_reason: scope.scope_reason,
                review_status: initialStatus,
                origin_node_id: node.id,
                origin_node_name: node.name,
                source: item.source || 'agent',
                hit_count: Number(item.hit_count || 0),
                synced_nodes: [node.name],
                created_at: item.created_at,
                last_synced_at: syncedAt,
                preserve_manual_review: true,
              });

              if (upsertRes.created) {
                newEntries++;
                sum.new_entries++;
                if (upsertRes.entry.review_status === 'approved') autoApproved++;
                else queuedPending++;
              } else if (!upsertRes.tombstone_skipped) {
                sum.updated_entries++;
              }
            }
          }
        } catch (err) {
          sum.ok = false;
          sum.error = err instanceof Error ? err.message : String(err);
        }
        nodeSummaryMap.set(node.id, sum);
      }),
    );

    if (action === 'sync' || action === 'push') {
      const approvedEntries = this.db.listFleetKBEntries({ review_status: 'approved' });
      const deletedEntries = this.db.listFleetKBEntries({ review_status: 'deleted', include_deleted: true });

      const pushDirtyByCode = new Map<string, Set<string>>();

      await Promise.all(
        nodes.map(async (node) => {
          const sum = nodeSummaryMap.get(node.id);
          const remoteMap = remoteByNodeId.get(node.id);
          if (!sum || !sum.supported || !remoteMap) return;

          // 1. Propagate tombstones first
          for (const del of deletedEntries) {
            const remoteHit = remoteMap.get(del.code.toLowerCase());
            if (!remoteHit) continue;
            try {
              const res = await this.artexClient.deleteKBEntryById(node, remoteHit.id);
              if (res.deleted) {
                remoteMap.delete(del.code.toLowerCase());
                sum.deleted_on_node++;
                tombstonesDeleted++;
              }
            } catch (err) {
              sum.ok = false;
              sum.error = sum.error || (err instanceof Error ? err.message : String(err));
            }
          }

          // 2. Push approved entries missing or updated on Master
          for (const entry of approvedEntries) {
            const codeKey = entry.code.toLowerCase();
            const remoteHit = remoteMap.get(codeKey);
            const masterUpdated = Boolean(entry.last_synced_at && entry.updated_at > entry.last_synced_at);
            const needsPush = !remoteHit || masterUpdated;
            if (!needsPush) {
              if (!entry.synced_nodes.includes(node.name)) {
                let s = pushDirtyByCode.get(entry.code);
                if (!s) {
                  s = new Set<string>();
                  pushDirtyByCode.set(entry.code, s);
                }
                s.add(node.name);
              }
              continue;
            }
            try {
              const saveRes = await this.artexClient.saveKBEntry(node, {
                code: entry.code,
                title: cleanKBInternalRefs(entry.title),
                component: entry.component,
                category: entry.category,
                polarity: entry.polarity,
                kind: entry.kind,
                severity: entry.severity,
                tags: entry.tags,
                cve: entry.cve,
                summary: cleanKBInternalRefs(entry.summary),
                usage: cleanKBInternalRefs(entry.usage),
                content: cleanKBInternalRefs(entry.content),
                verified: entry.verified,
                source: entry.origin_node_name === node.name && entry.source !== 'manual' ? entry.source : 'fleet-sync',
              });
              if (saveRes.supported) {
                sum.pushed++;
                pushedTotal++;
                let s = pushDirtyByCode.get(entry.code);
                if (!s) {
                  s = new Set<string>();
                  pushDirtyByCode.set(entry.code, s);
                }
                s.add(node.name);
              }
            } catch (err) {
              sum.ok = false;
              sum.error = sum.error || (err instanceof Error ? err.message : String(err));
            }
          }
        }),
      );

      for (const entry of approvedEntries) {
        const addedNodes = pushDirtyByCode.get(entry.code);
        if (!addedNodes || addedNodes.size === 0) continue;
        const merged = Array.from(new Set([...entry.synced_nodes, ...addedNodes]));
        this.db.updateFleetKBEntry(entry.code, {
          synced_nodes: merged,
          last_synced_at: syncedAt,
        });
      }
    }

    const by_node = Array.from(nodeSummaryMap.values());
    const stats = this.db.getFleetKBStats();
    const ok = by_node.every((n) => n.ok);
    const summary: KBSyncRunSummary = {
      ok,
      action,
      mode: effectiveMode,
      trigger: opts.trigger,
      synced_at: syncedAt,
      pulled_total: pulledTotal,
      skipped_incidents: skippedIncidents,
      new_entries: newEntries,
      auto_approved: autoApproved,
      queued_pending: queuedPending,
      pushed_total: pushedTotal,
      tombstones_deleted: tombstonesDeleted,
      stats,
      by_node,
    };

    const supportedCount = by_node.filter((n) => n.supported).length;
    this.db.addLog({
      level: ok ? 'info' : 'warn',
      category: 'kb',
      title: `KB 集群${action === 'pull' ? '拉取' : action === 'push' ? '下发' : '同步'}完成 (${opts.trigger === 'scheduler' ? '定时' : '手动'})`,
      detail: `模式=${effectiveMode} · 支持节点=${supportedCount}/${by_node.length} · 上传通用型=${pulledTotal}(新增 ${newEntries}, 自动通过 ${autoApproved}, 待审 ${queuedPending}, 跳过事件型留本地 ${skippedIncidents}) · 下发=${pushedTotal} · 清理墓碑=${tombstonesDeleted}`,
    });

    return summary;
  }

  async pushEntryToNodes(
    entry: FleetKBEntry,
    nodeIds?: string[],
  ): Promise<{
    entry: FleetKBEntry;
    pushed_nodes: string[];
    by_node: Array<{ node_id: string; node_name: string; ok: boolean; supported: boolean; error?: string }>;
  }> {
    const allNodes = this.db.listNodes().filter(isNodeSyncCandidate);
    const nodes = nodeIds?.length ? allNodes.filter((n) => nodeIds.includes(n.id)) : allNodes;
    const syncedAt = new Date().toISOString();
    const pushedNodes: string[] = [];

    const by_node = await Promise.all(
      nodes.map(async (node) => {
        try {
          const saveRes = await this.artexClient.saveKBEntry(node, {
            code: entry.code,
            title: cleanKBInternalRefs(entry.title),
            component: entry.component,
            category: entry.category,
            polarity: entry.polarity,
            kind: entry.kind,
            severity: entry.severity,
            tags: entry.tags,
            cve: entry.cve,
            summary: cleanKBInternalRefs(entry.summary),
            usage: cleanKBInternalRefs(entry.usage),
            content: cleanKBInternalRefs(entry.content),
            verified: entry.verified,
            source: 'fleet-sync',
          });
          if (!saveRes.supported) {
            return { node_id: node.id, node_name: node.name, ok: true, supported: false };
          }
          pushedNodes.push(node.name);
          return { node_id: node.id, node_name: node.name, ok: true, supported: true };
        } catch (err) {
          return {
            node_id: node.id,
            node_name: node.name,
            ok: false,
            supported: true,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const updated =
      this.db.updateFleetKBEntry(entry.code, {
        synced_nodes: Array.from(new Set([...entry.synced_nodes, ...pushedNodes])),
        last_synced_at: syncedAt,
      }) || entry;
    return { entry: updated, pushed_nodes: pushedNodes, by_node };
  }

  async approveAndBroadcast(
    code: string,
    opts?: { scope_type?: KBScopeType },
  ): Promise<{
    entry: FleetKBEntry;
    pushed_nodes: string[];
    by_node: Array<{ node_id: string; node_name: string; ok: boolean; supported: boolean; error?: string }>;
  }> {
    const patch: { review_status: KBReviewStatus; scope_type?: KBScopeType; scope_reason?: string } = {
      review_status: 'approved',
    };
    if (opts?.scope_type) {
      patch.scope_type = opts.scope_type;
      patch.scope_reason = opts.scope_type === 'generic' ? '人工标记为通用型并批准下发' : '人工标记为事件型';
    }
    const updated = this.db.updateFleetKBEntry(code, patch);
    if (!updated) {
      throw new Error(`知识库条目不存在: ${code}`);
    }
    const pushRes = await this.pushEntryToNodes(updated);
    this.db.addLog({
      level: pushRes.by_node.every((n) => n.ok) ? 'info' : 'warn',
      category: 'kb',
      title: `批准并下发 KB 条目：${updated.title}`,
      detail: `code=${updated.code} · 已同步 ${pushRes.pushed_nodes.length} 台支持节点`,
    });
    return pushRes;
  }

  async clusterDelete(code: string): Promise<KBClusterDeleteResult> {
    const marked = this.db.markFleetKBDeleted(code);
    if (!marked) {
      throw new Error(`知识库条目不存在: ${code}`);
    }
    const nodes = this.db.listNodes().filter(isNodeSyncCandidate);
    const by_node = await Promise.all(
      nodes.map(async (node) => {
        try {
          const res = await this.artexClient.deleteKBEntryByCode(node, marked.code);
          return {
            node_id: node.id,
            node_name: node.name,
            ok: true,
            supported: res.supported,
            existed: res.existed,
            deleted: res.deleted,
          };
        } catch (err) {
          return {
            node_id: node.id,
            node_name: node.name,
            ok: false,
            supported: true,
            existed: false,
            deleted: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const deletedNodes = by_node.filter((n) => n.deleted).length;
    const supportedCount = by_node.filter((n) => n.supported).length;
    const ok = by_node.every((n) => n.ok);
    this.db.addLog({
      level: ok ? 'info' : 'warn',
      category: 'kb',
      title: `全集群删除 KB 条目：${marked.title}`,
      detail: `code=${marked.code} · 删除命中 ${deletedNodes}/${supportedCount} 台支持节点（已写入墓碑防止回流）`,
    });

    return {
      ok,
      code: marked.code,
      review_status: marked.review_status,
      deleted_nodes: deletedNodes,
      total_nodes: nodes.length,
      by_node,
    };
  }
}

export interface CuratedKBSeedResult {
  loaded: number;
  inserted: number;
  skipped: number;
  filePath: string;
}

interface CuratedKBSeedFile {
  entries?: Array<Record<string, unknown>>;
}

/**
 * Populate missing curated generic KB entries from seeds/fleet-kb-approved.json
 * on startup without overwriting manual edits, origin metadata, or deleted tombstones.
 */
export function seedCuratedFleetKB(
  db: FleetDB,
  fleetRoot: string,
  opts?: { seedFilePath?: string },
): CuratedKBSeedResult {
  const filePath = opts?.seedFilePath || path.join(fleetRoot, 'seeds', 'fleet-kb-approved.json');
  if (!fs.existsSync(filePath)) {
    return { loaded: 0, inserted: 0, skipped: 0, filePath };
  }

  let parsed: CuratedKBSeedFile | Array<Record<string, unknown>>;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as
      | CuratedKBSeedFile
      | Array<Record<string, unknown>>;
  } catch (err) {
    console.warn(`[ArtexFleet] Failed to parse curated KB seeds (${filePath}):`, err);
    return { loaded: 0, inserted: 0, skipped: 0, filePath };
  }

  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.entries)
      ? parsed.entries
      : [];

  let inserted = 0;
  let skipped = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      skipped++;
      continue;
    }
    const rawTitle = cleanKBInternalRefs(String(item.title || ''));
    const component = String(item.component || '').trim();
    const code = normalizeKBSlugCode(
      typeof item.code === 'string' ? item.code : '',
      component,
      rawTitle,
    );
    if (!code || !rawTitle) {
      skipped++;
      continue;
    }

    const category = String(item.category || 'methodology').trim().toLowerCase() || 'methodology';
    const polRaw = String(item.polarity || 'positive').trim().toLowerCase();
    const polarity: 'positive' | 'context' | 'negative' =
      polRaw === 'negative' || polRaw === 'context' ? polRaw : 'positive';
    const kind = String(item.kind || 'playbook').trim().toLowerCase() || 'playbook';
    const severity = String(item.severity || '').trim().toLowerCase();
    const cve = String(item.cve || '').trim();
    const summary = cleanKBInternalRefs(String(item.summary || '')) || rawTitle;
    const usage = cleanKBInternalRefs(String(item.usage || ''));
    const content = cleanKBInternalRefs(String(item.content || ''));
    const rawTags = Array.isArray(item.tags) ? item.tags : [];
    const tags = Array.from(
      new Set(
        rawTags
          .map((t) => String(t || '').replace(/^\[+|\]+$/g, '').trim())
          .filter(Boolean),
      ),
    );
    const verified = item.verified === undefined ? true : Boolean(item.verified);
    const scopeReason =
      String(item.scope_reason || '').trim() || '预置精选 LLM/云凭据通用知识库';

    const secretErr = checkKBNoSecrets(
      code,
      rawTitle,
      component,
      cve,
      summary,
      usage,
      content,
      tags.join(','),
    );
    if (secretErr) {
      console.warn(`[ArtexFleet] Skipping unsafe KB seed ${code}: ${secretErr}`);
      skipped++;
      continue;
    }

    const existing = db.getFleetKBEntry(code);
    if (existing) {
      skipped++;
      continue;
    }

    db.upsertFleetKBEntry({
      code,
      title: rawTitle,
      component,
      category,
      polarity,
      kind,
      severity,
      tags,
      cve,
      summary,
      usage,
      content,
      verified,
      scope_type: 'generic',
      scope_reason: scopeReason,
      review_status: 'approved',
      origin_node_name: '预置通用库',
      source: 'fleet-seed',
      hit_count: 0,
      synced_nodes: [],
    });
    inserted++;
  }

  return { loaded: items.length, inserted, skipped, filePath };
}

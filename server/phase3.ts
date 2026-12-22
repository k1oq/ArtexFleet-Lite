import crypto from 'node:crypto';
import net from 'node:net';
import {
  ACCOUNT_CREDENTIAL_KINDS,
  decodeJwtPayloadSafe,
  parseAccountCredential,
  type AccountFormatSource,
  type AccountProviderKey,
} from './account-pool-format.js';
import {
  assessOpenAiCreditsRisk,
  estimateProviderTierAdvice,
  inferSupplyProviderKey,
  isCanaryOrOastUrl,
} from './credential-supply-format.js';
import type {
  AggregatedCredentialItem,
  ArchivedActivityRecord,
  BatchDispatchParams,
  DispatchGroupInput,
  DispatchStrategy,
  NodePublic,
  ParsedTarget,
  ScopeKindMode,
  SessionHighlightItem,
  SessionIndexRecord,
  TaskReportRecord,
} from './types.js';

const TWO_LEVEL_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'me.uk',
  'net.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'net.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'net.tw',
  'co.kr',
  'or.kr',
  'ac.kr',
  'go.kr',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'edu.br',
  'com.sg',
  'edu.sg',
  'gov.sg',
  'org.sg',
  'co.nz',
  'org.nz',
  'ac.nz',
  'govt.nz',
  'com.mx',
  'org.mx',
  'gob.mx',
  'edu.mx',
  'co.in',
  'net.in',
  'org.in',
  'ac.in',
  'gov.in',
  'com.tr',
  'org.tr',
  'edu.tr',
  'gov.tr',
  'com.ar',
  'org.ar',
  'gob.ar',
  'co.za',
  'org.za',
  'ac.za',
  'gov.za',
  'com.my',
  'org.my',
  'edu.my',
  'gov.my',
  'com.ph',
  'org.ph',
  'gov.ph',
  'com.vn',
  'org.vn',
  'gov.vn',
  'co.id',
  'or.id',
  'ac.id',
  'go.id',
  'web.id',
  'my.id',
  'biz.id',
  'sch.id',
  'desa.id',
  'co.th',
  'in.th',
  'or.th',
  'ac.th',
  'go.th',
  'com.ua',
  'org.ua',
  'gov.ua',
  'com.pl',
  'net.pl',
  'org.pl',
  'co.il',
  'org.il',
  'ac.il',
  'gov.il',
  'com.pk',
  'org.pk',
  'edu.pk',
  'gov.pk',
  'com.bd',
  'edu.bd',
  'org.bd',
  'gov.bd',
  'com.ng',
  'org.ng',
  'edu.ng',
  'gov.ng',
  'co.ke',
  'or.ke',
  'ac.ke',
  'go.ke',
  'com.eg',
  'edu.eg',
  'gov.eg',
  'com.sa',
  'edu.sa',
  'gov.sa',
  'co.ae',
  'ac.ae',
  'gov.ae',
  'com.co',
  'org.co',
  'edu.co',
  'gov.co',
  'com.pe',
  'org.pe',
  'gob.pe',
  'edu.pe',
  'com.np',
  'edu.np',
  'org.np',
  'ltd.uk',
  'plc.uk',
]);

const GENERIC_CCSLD_RE = /^(?:com|co|org|or|net|ne|edu|ac|gov|go|gob|govt|mil|sch)\.[a-z]{2}$/;

export function isTwoLevelPublicSuffix(lastTwo: string): boolean {
  const clean = (lastTwo || '').trim().toLowerCase();
  if (!clean) return false;
  return TWO_LEVEL_TLDS.has(clean) || GENERIC_CCSLD_RE.test(clean);
}

const REGISTRY_IGNORED_HOSTS = new Set([
  'localhost',
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  'www.w3.org',
  'purl.org',
  'ns.adobe.com',
  'open-xml.org',
]);

const REGISTRY_NON_TLD_EXT = new Set([
  'xlsx', 'xlsm', 'xls', 'csv', 'tsv', 'pdf', 'doc', 'docx', 'ppt', 'pptx',
  'txt', 'md', 'log', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico',
  'zip', 'rar', '7z', 'tar', 'gz', 'xml', 'json', 'yaml', 'yml', 'toml',
  'ini', 'conf', 'cfg', 'env', 'rels', 'js', 'mjs', 'cjs', 'jsx', 'ts',
  'tsx', 'css', 'html', 'htm', 'php', 'jsp', 'asp', 'aspx', 'py', 'go',
  'java', 'rb', 'rs', 'sh', 'bat', 'ps1', 'exe', 'dll', 'so', 'sql', 'db',
]);

export function parseTargetsText(text: string): ParsedTarget[] {
  const out: ParsedTarget[] = [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split('|').map((s) => s.trim());
    const target = parts[0];
    if (!target) continue;
    out.push({
      raw: trimmed,
      target,
      name: parts[1] || undefined,
      goal: parts[2] || undefined,
    });
  }
  return out;
}

export function extractRootDomain(host: string): string {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (isTwoLevelPublicSuffix(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Normalize any target string strictly into a registrable root domain (eTLD+1).
 * Subdomains are folded into their apex domain; standalone pure IPs and CIDRs
 * are intentionally excluded from the global asset deduplication registry.
 */
export function normalizeRegistryRootOrIp(
  rawInput: string,
): { target_key: string; display_value: string; scope_kind: 'root_domain' } | null {
  let cleaned = (rawInput || '')
    .trim()
    .replace(/^(?:domain|url|ip|cidr):/i, '')
    .replace(/[.,;:!?)\]}'"`，；。！？、]+$/g, '')
    .trim();
  if (!cleaned) return null;

  const { host, isCidr } = extractHostOrCidr(cleaned);
  if (!host || /\s/.test(host)) return null;
  if (isCidr || net.isIP(host) !== 0) return null;

  if (
    REGISTRY_IGNORED_HOSTS.has(host) ||
    host.endsWith('.in-addr.arpa') ||
    host.endsWith('.ip6.arpa') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return null;
  }

  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  if (
    !labels.every(
      (lbl) => lbl.length >= 1 && lbl.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(lbl),
    )
  ) {
    return null;
  }
  const tld = labels[labels.length - 1];
  if (REGISTRY_NON_TLD_EXT.has(tld)) return null;
  if (!/^(?:[a-z]{2,18}|xn--[a-z0-9-]{2,59})$/.test(tld)) return null;

  const root = extractRootDomain(host);
  if (!root || REGISTRY_IGNORED_HOSTS.has(root) || isTwoLevelPublicSuffix(root)) return null;
  return { target_key: `domain:${root}`, display_value: root, scope_kind: 'root_domain' };
}

export function extractHostOrCidr(rawTarget: string): { host: string; isCidr: boolean } {
  const trimmed = rawTarget.trim();
  if (!trimmed) return { host: '', isCidr: false };

  // Detect CIDR first before treating '/' as URL path
  if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(trimmed) || (!trimmed.includes('://') && /^[0-9a-fA-F:]+\/\d{1,3}$/.test(trimmed))) {
    return { host: trimmed, isCidr: true };
  }

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    try {
      const u = new URL(candidate);
      candidate = u.hostname;
    } catch {
      // fall through
    }
  } else {
    candidate = candidate.split('/')[0];
    if (candidate.startsWith('[')) {
      const end = candidate.indexOf(']');
      if (end > 0) candidate = candidate.slice(1, end);
    } else if ((candidate.match(/:/g) || []).length === 1) {
      candidate = candidate.split(':')[0];
    }
  }

  candidate = candidate.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return { host: candidate, isCidr: false };
}

export function inferTaskScope(
  rawTarget: string,
  mode: ScopeKindMode = 'auto',
): { kind: 'cidr' | 'ip' | 'subdomain' | 'root_domain'; value: string } | null {
  if (mode === 'none') return null;
  const { host, isCidr } = extractHostOrCidr(rawTarget);
  if (!host || /\s/.test(host)) return null;

  if (isCidr) {
    if (mode === 'auto' || mode === 'cidr') {
      return { kind: 'cidr', value: host };
    }
    return null;
  }

  if (net.isIP(host) !== 0) {
    if (mode === 'cidr') {
      const suffix = net.isIPv6(host) ? '/128' : '/32';
      return { kind: 'cidr', value: `${host}${suffix}` };
    }
    if (mode === 'auto' || mode === 'ip') {
      return { kind: 'ip', value: host };
    }
    return null;
  }

  if (mode === 'ip' || mode === 'cidr') return null;

  const root = extractRootDomain(host);
  if (mode === 'root_domain') {
    return { kind: 'root_domain', value: root };
  }
  if (mode === 'subdomain') {
    return { kind: 'subdomain', value: host };
  }
  return host === root
    ? { kind: 'root_domain', value: host }
    : { kind: 'subdomain', value: host };
}

export function assignTargetsToNodes(
  targets: ParsedTarget[],
  nodes: NodePublic[],
  strategy: DispatchStrategy,
  activeTaskCountByNode: Record<string, number> = {},
  tagFilter?: string,
): Array<{ node: NodePublic; target: ParsedTarget }> {
  if (targets.length === 0 || nodes.length === 0) return [];

  let pool = nodes;
  if (strategy === 'by_tag' && tagFilter && tagFilter.trim() !== '') {
    const tag = tagFilter.trim().toLowerCase();
    const matched = nodes.filter((n) => n.tags.some((t) => t.toLowerCase() === tag));
    if (matched.length === 0) return [];
    pool = matched;
  }

  if (strategy === 'broadcast') {
    const assignments: Array<{ node: NodePublic; target: ParsedTarget }> = [];
    for (const target of targets) {
      for (const node of pool) {
        assignments.push({ node, target });
      }
    }
    return assignments;
  }

  if (strategy === 'least_busy') {
    const counts = new Map<string, number>();
    for (const n of pool) {
      counts.set(n.id, activeTaskCountByNode[n.id] ?? 0);
    }
    return targets.map((target) => {
      let best = pool[0];
      let bestCount = counts.get(best.id) ?? 0;
      for (let i = 1; i < pool.length; i++) {
        const cur = pool[i];
        const c = counts.get(cur.id) ?? 0;
        if (c < bestCount) {
          best = cur;
          bestCount = c;
        }
      }
      counts.set(best.id, bestCount + 1);
      return { node: best, target };
    });
  }

  // round_robin & by_tag default to deterministic round-robin
  return targets.map((target, idx) => ({
    node: pool[idx % pool.length],
    target,
  }));
}

export function extractFindingAssetsText(finding: Record<string, unknown>): string {
  if (Array.isArray(finding.assets)) {
    const vals = finding.assets
      .map((a) => {
        if (typeof a === 'string') return a.trim();
        if (a && typeof a === 'object') {
          const obj = a as Record<string, unknown>;
          return String(obj.value || obj.label || obj.name || '').trim();
        }
        return '';
      })
      .filter(Boolean)
      .sort();
    if (vals.length > 0) return vals.join(', ');
  }
  return String(finding.url || finding.endpoint || finding.target || '').trim();
}

export interface DedupFindingSource {
  node_id: string;
  node_name: string;
  finding_id: string | number;
}

export function deduplicateFindings(
  findings: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const f of findings) {
    const sev = String(f.severity || f.Severity || 'info').toLowerCase().trim();
    const cls = String(f.vuln_class || f.category || '').toLowerCase().trim();
    const title = String(f.title || f.name || '').toLowerCase().trim();
    const assetKey = extractFindingAssetsText(f).toLowerCase();
    const key = `${sev}::${cls}::${title}::${assetKey}`;

    const src: DedupFindingSource = {
      node_id: String(f._node_id || ''),
      node_name: String(f._node_name || ''),
      finding_id: (f.finding_id ?? f.id ?? '') as string | number,
    };

    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...f,
        _sources: [src],
        _occurrence_count: 1,
      });
    } else {
      const sources = existing._sources as DedupFindingSource[];
      if (!sources.some((s) => s.node_id === src.node_id && String(s.finding_id) === String(src.finding_id))) {
        sources.push(src);
      }
      existing._occurrence_count = sources.length;
    }
  }
  return Array.from(map.values());
}

export interface ClusterReportInput {
  generatedAt: string;
  nodesSynced: number;
  tasks: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
  severityCounts: Record<string, number>;
  deduplicated: boolean;
}

export function renderClusterMarkdownReport(input: ClusterReportInput): string {
  const lines: string[] = [
    '# ARTEX 分布式集群渗透汇总报告',
    '',
    `- **生成时间**: ${input.generatedAt}`,
    `- **已同步节点数**: ${input.nodesSynced}`,
    `- **任务总数**: ${input.tasks.length}`,
    `- **漏洞总数 (${input.deduplicated ? '跨节点去重后' : '原始全量'})**: ${input.findings.length}`,
    `- **严重度分布**: Critical=${input.severityCounts.critical ?? 0}, High=${input.severityCounts.high ?? 0}, Medium=${input.severityCounts.medium ?? 0}, Low=${input.severityCounts.low ?? 0}, Info=${input.severityCounts.info ?? 0}`,
    '',
    '## 一、漏洞发现汇总',
    '',
    '| 严重度 | 漏洞标题 | 类型 | 关联资产 / 目标 | 来源节点 | 状态 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];

  for (const f of input.findings) {
    const sev = String(f.severity || f.Severity || 'info').toUpperCase();
    const title = String(f.title || f.name || '-').replace(/\|/g, '\\|');
    const cls = String(f.vuln_class || f.category || '-').replace(/\|/g, '\\|');
    const assets = (extractFindingAssetsText(f) || '-').replace(/\|/g, '\\|');
    const sources = Array.isArray(f._sources)
      ? (f._sources as DedupFindingSource[]).map((s) => s.node_name).join(', ')
      : String(f._node_name || f.node_name || '-');
    const status = String(f.status || '-');
    lines.push(`| ${sev} | ${title} | ${cls} | ${assets} | ${sources} | ${status} |`);
  }

  lines.push('', '## 二、集群任务列表', '', '| 来源节点 | 任务 ID | 状态 | 描述 / 目标 | Goals |', '| --- | --- | --- | --- | --- |');
  for (const t of input.tasks) {
    const node = String(t._node_name || t.node_name || '-');
    const id = String(t.id || '-');
    const status = String(t.status || '-');
    const desc = String(t.description || t.goal || '-').replace(/\|/g, '\\|').slice(0, 120);
    const goals = `${t.goals_met ?? 0}/${t.goals_total ?? 0}`;
    lines.push(`| ${node} | ${id} | ${status} | ${desc} | ${goals} |`);
  }

  lines.push('');
  return lines.join('\n');
}

export function extractImportantHighlights(
  activities: ArchivedActivityRecord[],
  sessionMetaMap?: Map<string, SessionIndexRecord>,
): SessionHighlightItem[] {
  const out: SessionHighlightItem[] = [];
  for (const a of activities) {
    const isMain = a.session_key === 'main' || a.session_key.startsWith('main:');
    if (!isMain || (a.kind !== 'text' && a.kind !== 'result')) continue;
    const content = (a.detail || a.summary || '').trim();
    if (!content || content.length < 30) continue;

    const hasTable = /\|\s*[-:]{2,}\s*\|/.test(content);
    const tags: string[] = [];
    if (hasTable) tags.push('表格成果');
    if (/\b(?:sk-[a-z0-9_-]{10,}|gsk_[a-z0-9_-]{10,}|ghp_[a-z0-9]{10,}|akia[0-9a-z]{12,})\b|(?:key|token|密码|凭据|secret|api\s*key)/i.test(content)) {
      tags.push('凭据/Key');
    }
    if (/漏洞|cve-\d+|xss|sqli|sql\s*注入|ssrf|rce|越权|idor|bola|root|shell|提权|未授权|高危|critical/i.test(content)) {
      tags.push('漏洞/权限');
    }
    if (/总结|汇总|成果|清单|战果|结论|summary|findings|report/i.test(content)) {
      tags.push('阶段汇总');
    }

    const isImportant = tags.length > 0 || (a.kind === 'result' && content.length >= 100) || content.length >= 280;
    if (!isImportant) continue;

    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const headingLine = lines.find((l) => /^#{1,4}\s+/.test(l)) || lines[0] || `会话 #${a.seq}`;
    const title = headingLine.replace(/^#+\s*/, '').slice(0, 90);
    const meta = sessionMetaMap?.get(`${a.node_id}:${a.task_id}`);

    out.push({
      id: `${a.node_id}:${a.task_id}:${a.seq}`,
      node_id: a.node_id,
      node_name: a.node_name || meta?.node_name || a.node_id,
      task_id: a.task_id,
      task_name: meta?.task_name || `Task #${a.task_id}`,
      seq: a.seq,
      ts: a.ts,
      worker: a.worker || 'mainagent',
      kind: a.kind,
      title,
      tags,
      has_table: hasTable,
      content,
    });
  }
  return out;
}

export const DEFAULT_AZURE_API_VERSION = '2025-01-04-preview';

const AZURE_AI_HOST_RE =
  /\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com|azure-api\.net)$/i;

const AWS_REGION_RE =
  /\b((?:us|eu|ap|ca|sa|me|af|il)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d)\b/i;

const SECRET_PATTERNS: Array<{ kind: string; provider_group: string; label: string; regex: RegExp }> = [
  { kind: 'anthropic_key', provider_group: 'ant', label: 'Anthropic Key', regex: /\bsk-ant-(?:api\d+-|oat\d+-|admin\d+-|usr-)[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'openai_key', provider_group: 'oai', label: 'OpenAI Key', regex: /\bsk-(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'openrouter_key', provider_group: 'or', label: 'OpenRouter Key', regex: /\bsk-or-v1-[a-f0-9]{48,}\b/g },
  { kind: 'moonshot_key', provider_group: 'moonshot', label: 'Kimi Code Key', regex: /\bsk-kimi-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'xai_key', provider_group: 'xai', label: 'xAI Key', regex: /\bxai-[A-Za-z0-9_-]{24,}\b/g },
  { kind: 'gemini_key', provider_group: 'gemini', label: 'Gemini Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'vertex_api_key', provider_group: 'vertex', label: 'Vertex AI Key', regex: /\bAQ\.Ab8[A-Za-z0-9_-]{30,120}\b/g },
  { kind: 'aws_bedrock_key', provider_group: 'aws', label: 'AWS Bedrock Key', regex: /(?<![A-Za-z0-9+/_-])ABSK[A-Za-z0-9+/=_-]{32,512}(?![A-Za-z0-9+/=_-])/g },
  { kind: 'aws_ak', provider_group: 'other', label: 'AWS IAM AK', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'groq_key', provider_group: 'other', label: 'Groq Key', regex: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github_token', provider_group: 'other', label: 'GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { kind: 'slack_token', provider_group: 'other', label: 'Slack Token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { kind: 'generic_sk', provider_group: 'sk', label: 'Generic API Key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
];

function stripMarkdownCellFormatting(raw: string): string {
  return (raw || '')
    .replace(/`+/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$2')
    .trim();
}

export function normalizeAzureResourceUrl(rawUrl: string): {
  resource: string;
  apiVersion: string;
  deployment: string;
} | null {
  const cleaned = stripMarkdownCellFormatting(rawUrl)
    .replace(/[.,;'"`)\]]+$/, '')
    .trim();
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (!AZURE_AI_HOST_RE.test(parsed.hostname)) return null;
    const apiVersion = parsed.searchParams.get('api-version')?.trim() || '';
    const depMatch = /\/openai\/deployments\/([A-Za-z0-9._-]+)/i.exec(parsed.pathname);
    const deployment = depMatch?.[1] || '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    let resource = `${parsed.protocol}//${parsed.host}`;
    if (/\/openai\/v1$/i.test(pathname)) {
      resource = `${parsed.protocol}//${parsed.host}${pathname}`;
    } else if (/\/openai\/v1\//i.test(pathname)) {
      const idx = pathname.toLowerCase().indexOf('/openai/v1');
      resource = `${parsed.protocol}//${parsed.host}${pathname.slice(0, idx + '/openai/v1'.length)}`;
    } else if (/\/anthropic(?:\/v1(?:\/messages)?)?$/i.test(pathname) || /\/anthropic\//i.test(pathname)) {
      resource = `${parsed.protocol}//${parsed.host}/anthropic/v1/messages`;
    } else if (/\.azure-api\.net$/i.test(parsed.hostname) && /\/openai\/deployments\b/i.test(pathname)) {
      const idx = pathname.toLowerCase().indexOf('/openai/deployments');
      const prefix = pathname.slice(0, idx);
      resource = `${parsed.protocol}//${parsed.host}${prefix}`;
    } else if (/\.azure-api\.net$/i.test(parsed.hostname) && pathname && !/^\/openai\/deployments\b/i.test(pathname)) {
      resource = `${parsed.protocol}//${parsed.host}${pathname}`;
    }
    return { resource, apiVersion, deployment };
  } catch {
    return null;
  }
}

export function isPlausibleAzureApiKey(rawKey: string): boolean {
  const k = stripMarkdownCellFormatting(rawKey);
  if (!k || k.length < 24 || k.length > 128) return false;
  if (/[\s<>|*•…]|\.\.\.|^https?:\/\//i.test(k)) return false;
  if (/^(?:sk-|AIza|gsk_|gh[pousr]_|AKIA|ASIA|xox[baprs]-|AQ\.Ab8|ABSK)/i.test(k)) return false;
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(k)) return false;
  // Require real entropy (must contain at least a digit and a letter, not plain English prose/UUID with hyphens)
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(k)) return false;
  if (!/[0-9]/.test(k) || !/[A-Za-z]/.test(k)) return false;
  return true;
}

function isPlausibleAwsSecretKey(raw: string): boolean {
  const s = stripMarkdownCellFormatting(raw);
  if (!/^[A-Za-z0-9/+=]{40}$/.test(s)) return false;
  if (/^(?:AKIA|ASIA)/i.test(s)) return false;
  if (!/[0-9]/.test(s) || !/[A-Za-z]/.test(s)) return false;
  if (/^[a-f0-9]{40}$/i.test(s)) return false; // SHA-1 hex hash, not AWS 40-char base64-like secret
  return true;
}

export function isPlausibleAbskBedrockKey(raw: string): boolean {
  const s = stripMarkdownCellFormatting(raw);
  if (!/^ABSK[A-Za-z0-9+/=_-]{32,512}$/.test(s)) return false;
  try {
    const rawB64 = s.slice(4).replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (rawB64.length % 4)) % 4;
    const decoded = Buffer.from(rawB64 + '='.repeat(padLen), 'base64').toString('utf8');
    return (
      decoded.startsWith('BedrockAPIKey-') ||
      /^[A-Za-z0-9+=,.@_-]{1,64}-at-\d{12}:[A-Za-z0-9+/=_-]{16,}$/.test(decoded)
    );
  } catch {
    return false;
  }
}

function isAzureV1Endpoint(resourceUrl: string): boolean {
  return (
    /\/(?:openai\/v1|anthropic(?:\/v1(?:\/messages)?)?)$/i.test(resourceUrl) ||
    /services\.ai\.azure\.com|azure-api\.net/i.test(resourceUrl)
  );
}

function azureApiVersionRank(ver: string): number {
  const v = (ver || '').trim().toLowerCase();
  if (!v || v === 'n/a') return 0;
  if (v === 'v1') return 100;
  const m = /^(202\d)-(\d{2})-(\d{2})(-preview)?$/.exec(v);
  if (!m) return 10;
  const score = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
  // Slightly prefer GA/known stable or newer preview dates
  return score;
}

function normalizeGatewayUrl(raw: string): string {
  const cleaned = stripMarkdownCellFormatting(raw)
    .replace(/[.,;'"`)\]]+$/, '')
    .trim();
  if (!/^https?:\/\//i.test(cleaned)) return '';
  try {
    const u = new URL(cleaned);
    if (!u.hostname || !u.hostname.includes('.')) return '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}
function normalizeRelayApiBaseUrl(raw: string): string {
  const clean = normalizeGatewayUrl(raw);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    let p = u.pathname.replace(/\/+$/, '');
    // Strip known endpoint suffixes like /v1/signup, /v1/models, /v1/chat/completions, /v1/keys -> /v1
    p = p.replace(/\/(signup|register|keys|models|chat\/completions|completions|embeddings)$/i, '');
    if (!p || p === '/') {
      p = '/v1';
    }
    return `${u.protocol}//${u.host}${p}`;
  } catch {
    return clean;
  }
}

function isPlausibleCustomRelayKey(raw: string): boolean {
  const k = stripMarkdownCellFormatting(raw);
  if (!k || k.length < 16 || k.length > 128) return false;
  if (/[\s<>|*•…]|\.\.\.|^https?:\/\//i.test(k)) return false;
  if (/^(?:sk-|AIza|gsk_|gh[pousr]_|AKIA|ASIA|xox[baprs]-|AQ\.Ab8|ABSK|no-auth$|none$)/i.test(k)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(k)) return false;
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(k)) return false;
  if (/placeholder|example|dummy|mock|your[_-]?key|test[_-]?key/i.test(k)) return false;
  if (!/[0-9]/.test(k) || !/[A-Za-z]/.test(k)) return false;
  return true;
}

function normalizeAuthHeaderHint(raw: string): string {
  const s = stripMarkdownCellFormatting(raw);
  if (!s) return '';
  if (/authorization\s*:\s*bearer|\bbearer\b/i.test(s)) return 'Authorization: Bearer';
  if (/ocp-apim-subscription-key/i.test(s) && !/api-key/i.test(s)) return 'Ocp-Apim-Subscription-Key';
  if (/api-key/i.test(s)) return 'api-key';
  return s.slice(0, 40);
}

function extractBalancedJsonObjects(
  text: string,
  markerRe: RegExp,
  opts?: { maxSearchBack?: number; maxLen?: number },
): Array<{ obj: Record<string, unknown>; index: number }> {
  const results: Array<{ obj: Record<string, unknown>; index: number }> = [];
  const back = opts?.maxSearchBack ?? 400;
  const maxLen = opts?.maxLen ?? 8192;
  markerRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(text)) !== null) {
    const startSearch = Math.max(0, m.index - back);
    const escaped = m[0].startsWith('\\"');
    let bal = 0;
    let inBackStr = false;
    let openIdx = -1;
    for (let k = m.index - 1; k >= startSearch; k--) {
      const ch = text[k];
      if (ch === '"' && (k === 0 || text[k - 1] !== '\\')) {
        inBackStr = !inBackStr;
        continue;
      }
      if (inBackStr) continue;
      if (ch === '}') {
        bal++;
      } else if (ch === '{') {
        if (bal === 0) {
          openIdx = k;
          break;
        }
        bal--;
      }
    }
    if (openIdx < startSearch) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let endIdx = -1;
    const maxEnd = Math.min(text.length, openIdx + maxLen);
    for (let i = openIdx; i < maxEnd; i++) {
      const ch = text[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            endIdx = i + 1;
            break;
          }
        }
      }
    }
    if (endIdx <= openIdx) continue;
    let candidate = text.slice(openIdx, endIdx);
    if (escaped) {
      candidate = candidate.replace(/\\"/g, '"').replace(/\\\\n/g, '\\n');
    }
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        results.push({ obj, index: openIdx });
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return results;
}

function normalizeRfc3339Utc(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return new Date(Date.now() + 3599 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normalizeAntigravityAuthObject(obj: Record<string, unknown>): {
  canonicalJson: string;
  email: string;
  refreshToken: string;
  expiry: string;
  projectId: string;
} | null {
  const tokenObj =
    obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token)
      ? (obj.token as Record<string, unknown>)
      : null;

  const isNative = Boolean(obj.id_token_email && tokenObj);
  const isCliProxy = String(obj.type || '').trim().toLowerCase() === 'antigravity';
  if (!isNative && !isCliProxy) return null;

  const email = String(obj.id_token_email || obj.email || '').trim();
  const refreshToken = String(tokenObj?.refresh_token || obj.refresh_token || '').trim();
  const accessToken = String(tokenObj?.access_token || obj.access_token || '').trim();
  const tokenType = String(tokenObj?.token_type || obj.token_type || 'Bearer').trim() || 'Bearer';
  const rawExpiresIn = Number(tokenObj?.expires_in ?? obj.expires_in ?? 3599);
  const expiresIn = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.round(rawExpiresIn) : 3599;
  const expiry = normalizeRfc3339Utc(tokenObj?.expiry ?? obj.expiry ?? obj.expired);
  const authMethod = String(obj.auth_method || 'consumer').trim() || 'consumer';
  const projectId = String(obj.project_id || '').trim();

  if (!email.includes('@') || !refreshToken.startsWith('1//0') || refreshToken.length < 24) return null;
  if (/\.\.\.|…|\*{3,}|\[?(?:REDACTED|TRUNCATED|OMITTED|MASKED)\]?|<truncated>/i.test(`${refreshToken} ${accessToken}`)) {
    return null;
  }
  if (/example\.com|placeholder|dummy|your[-_]?email|1\/\/0EXAMPLE/i.test(`${email} ${refreshToken}`)) {
    return null;
  }

  const canonicalObj = {
    auth_method: authMethod,
    id_token_email: email,
    token: {
      access_token: accessToken,
      token_type: tokenType,
      refresh_token: refreshToken,
      expiry,
      expires_in: expiresIn,
    },
  };
  return {
    canonicalJson: JSON.stringify(canonicalObj),
    email,
    refreshToken,
    expiry,
    projectId,
  };
}

function extractAntigravityAuthJsons(text: string): Array<{
  canonicalJson: string;
  email: string;
  refreshToken: string;
  expiry: string;
  projectId: string;
  index: number;
}> {
  const results: Array<{
    canonicalJson: string;
    email: string;
    refreshToken: string;
    expiry: string;
    projectId: string;
    index: number;
  }> = [];
  if (!text || (!text.includes('id_token_email') && !text.includes('antigravity'))) return results;
  const seenRt = new Set<string>();
  const markerRe = /\\?"(?:id_token_email|type)\\?"\s*:\s*\\?"(?:[^"\\]+@[^"\\]+|antigravity)\\?"/g;
  for (const { obj, index } of extractBalancedJsonObjects(text, markerRe, { maxSearchBack: 1500, maxLen: 8192 })) {
    const norm = normalizeAntigravityAuthObject(obj);
    if (!norm || seenRt.has(norm.refreshToken)) continue;
    seenRt.add(norm.refreshToken);
    results.push({ ...norm, index });
  }
  return results;
}

const ACCOUNT_MASK_RE = /\.\.\.|…|\*{3,}|\[?(?:REDACTED|TRUNCATED|OMITTED|MASKED)\]?|<truncated>/i;
const ACCOUNT_PLACEHOLDER_RE = /example\.com|placeholder|dummy|your[-_]?email|1\/\/0EXAMPLE|sk-ant-(?:oat|ort)0+-(?:test|example|dummy)/i;
const NON_AI_GOOGLE_SCOPE_RE = /gmail\.readonly|drive\.photos\.readonly|\/auth\/drive\b|chat\.memberships\.readonly|chat\.messages\.readonly/i;

export interface ExtractedAccountCandidate {
  provider: AccountProviderKey;
  kind: string;
  label: string;
  username: string;
  email: string;
  accountId: string;
  planType: string;
  refreshToken: string;
  accessToken: string;
  formatSource: AccountFormatSource;
  secret: string;
  noteTag: string;
  contextSnippet: string;
  index: number;
}

function extractCodexOauthCredentials(text: string): ExtractedAccountCandidate[] {
  const results: ExtractedAccountCandidate[] = [];
  if (!text) return results;
  const hasMarker =
    text.includes('auth_mode') ||
    text.includes('rt.1.') ||
    text.includes('"codex"') ||
    text.includes('"codex"'.replace('"', '\\"'));
  if (!hasMarker) return results;

  const seenRt = new Set<string>();

  // 1. JSON objects (Codex CLI auth.json or CLIProxyAPI type: codex)
  const markerRe = /\\?"(?:auth_mode|type)\\?"\s*:\s*\\?"(?:chatgpt|codex)\\?"/g;
  for (const { obj, index } of extractBalancedJsonObjects(text, markerRe, { maxSearchBack: 1500, maxLen: 16384 })) {
    const tokens =
      obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)
        ? (obj.tokens as Record<string, unknown>)
        : null;
    const rawRt = String(tokens?.refresh_token || obj.refresh_token || '').trim();
    if (!rawRt || !/^(?:rt\.1\.|rt_)[A-Za-z0-9._-]{20,}$/.test(rawRt) || ACCOUNT_MASK_RE.test(rawRt)) {
      continue;
    }
    if (ACCOUNT_PLACEHOLDER_RE.test(rawRt) || seenRt.has(rawRt)) continue;

    const rawAt = String(tokens?.access_token || obj.access_token || '').trim();
    const rawIdTok = String(tokens?.id_token || obj.id_token || '').trim();
    const accessToken = rawAt && !ACCOUNT_MASK_RE.test(rawAt) ? rawAt : '';
    const idToken = rawIdTok && !ACCOUNT_MASK_RE.test(rawIdTok) ? rawIdTok : '';

    const idJwt = decodeJwtPayloadSafe(idToken);
    const atJwt = decodeJwtPayloadSafe(accessToken);
    const jwt = idJwt || atJwt;
    const authClaim =
      jwt && jwt['https://api.openai.com/auth'] && typeof jwt['https://api.openai.com/auth'] === 'object'
        ? (jwt['https://api.openai.com/auth'] as Record<string, unknown>)
        : null;
    const profClaim =
      jwt && jwt['https://api.openai.com/profile'] && typeof jwt['https://api.openai.com/profile'] === 'object'
        ? (jwt['https://api.openai.com/profile'] as Record<string, unknown>)
        : null;

    let email = String(obj.email || jwt?.email || profClaim?.email || '').trim();
    let accountId = String(tokens?.account_id || obj.account_id || authClaim?.chatgpt_account_id || '').trim();
    let planType = String(obj.plan_type || authClaim?.chatgpt_plan_type || '').trim();

    if (!email || !accountId) {
      const win = text.slice(Math.max(0, index - 160), Math.min(text.length, index + 1200));
      if (!email) {
        const em = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(win)?.[1] || '';
        if (em && !ACCOUNT_PLACEHOLDER_RE.test(em)) email = em;
      }
      if (!accountId) {
        accountId = /(?:chatgpt_account_id|account_id)\s*[=:"']+\s*([0-9a-f-]{32,36})/i.exec(win)?.[1] || '';
      }
      if (!planType) {
        planType = /ChatGPT\s+(Pro|Plus|Team|Enterprise|Free)\b/i.exec(win)?.[1] || '';
      }
    }
    if (ACCOUNT_PLACEHOLDER_RE.test(email)) continue;

    seenRt.add(rawRt);
    const isCliProxy = String(obj.type || '').trim().toLowerCase() === 'codex';
    const canonicalObj = isCliProxy
      ? {
          type: 'codex',
          ...(email ? { email } : {}),
          ...(accountId ? { account_id: accountId } : {}),
          ...(planType ? { plan_type: planType } : {}),
          ...(accessToken ? { access_token: accessToken } : {}),
          ...(idToken ? { id_token: idToken } : {}),
          refresh_token: rawRt,
          ...(obj.expired ? { expired: String(obj.expired) } : {}),
          ...(obj.last_refresh ? { last_refresh: String(obj.last_refresh) } : {}),
        }
      : {
          auth_mode: 'chatgpt',
          OPENAI_API_KEY: null,
          ...(email ? { email } : {}),
          ...(planType ? { plan_type: planType } : {}),
          tokens: {
            id_token: idToken,
            access_token: accessToken,
            refresh_token: rawRt,
            ...(accountId ? { account_id: accountId } : {}),
          },
          ...(obj.last_refresh ? { last_refresh: String(obj.last_refresh) } : {}),
        };

    const pNorm = parseAccountCredential({
      kind: 'codex_oauth_json',
      provider_group: 'codex_oauth',
      username: email,
      secret: JSON.stringify(canonicalObj),
    });

    results.push({
      provider: 'codex_oauth',
      kind: 'codex_oauth_json',
      label: 'OpenAI Codex / ChatGPT',
      username: pNorm.email || pNorm.accountId,
      email: pNorm.email,
      accountId: pNorm.accountId,
      planType: pNorm.planType,
      refreshToken: rawRt,
      accessToken,
      formatSource: 'json',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=json',
      contextSnippet: [
        pNorm.email ? `email=${pNorm.email}` : '',
        pNorm.accountId ? `account_id=${pNorm.accountId}` : '',
        pNorm.planType ? `plan=${pNorm.planType}` : '',
      ]
        .filter(Boolean)
        .join(' | '),
      index,
    });
  }

  // 2. Standalone rt.1.<token> refresh tokens in reports / tables
  const rtRe = /(?<![A-Za-z0-9_-])(rt\.1\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*)/g;
  let rm: RegExpExecArray | null;
  while ((rm = rtRe.exec(text)) !== null) {
    const rt = rm[1];
    if (rt.length < 30) continue;
    const tailAfter = text.slice(rm.index + rt.length, rm.index + rt.length + 6);
    if (/^(?:\.{2,}|…|\*{2,})/.test(tailAfter) || ACCOUNT_MASK_RE.test(rt) || ACCOUNT_PLACEHOLDER_RE.test(rt)) {
      continue;
    }
    if (seenRt.has(rt)) continue;

    const win = text.slice(Math.max(0, rm.index - 240), Math.min(text.length, rm.index + rt.length + 260));
    const em = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(win)?.[1] || '';
    const email = em && !ACCOUNT_PLACEHOLDER_RE.test(em) ? em : '';
    const accountId = /(?:chatgpt_account_id|account_id)\s*[=:"']+\s*([0-9a-f-]{32,36})/i.exec(win)?.[1] || '';
    const planType = /(?:ChatGPT|Codex)\s+(Pro|Plus|Team|Enterprise|Free)\b/i.exec(win)?.[1] || '';
    const jwtMatch = /\b(eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})\b/.exec(win)?.[1] || '';
    const accessToken = jwtMatch && !ACCOUNT_MASK_RE.test(jwtMatch) ? jwtMatch : '';

    seenRt.add(rt);
    const canonicalObj = {
      auth_mode: 'chatgpt',
      ...(email ? { email } : {}),
      ...(planType ? { plan_type: planType } : {}),
      tokens: {
        id_token: '',
        access_token: accessToken,
        refresh_token: rt,
        ...(accountId ? { account_id: accountId } : {}),
      },
    };
    const pNorm = parseAccountCredential({
      kind: 'codex_oauth_json',
      provider_group: 'codex_oauth',
      username: email,
      secret: JSON.stringify(canonicalObj),
      note: 'format=refresh_token',
    });

    results.push({
      provider: 'codex_oauth',
      kind: 'codex_oauth_json',
      label: 'OpenAI Codex / ChatGPT',
      username: pNorm.email || pNorm.accountId,
      email: pNorm.email,
      accountId: pNorm.accountId,
      planType: pNorm.planType,
      refreshToken: rt,
      accessToken,
      formatSource: 'refresh_token',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=refresh_token',
      contextSnippet: [
        pNorm.email ? `email=${pNorm.email}` : '',
        pNorm.accountId ? `account_id=${pNorm.accountId}` : '',
        pNorm.planType ? `plan=${pNorm.planType}` : '',
      ]
        .filter(Boolean)
        .join(' | '),
      index: rm.index,
    });
  }

  return results;
}

function extractClaudeOauthCredentials(text: string): ExtractedAccountCandidate[] {
  const results: ExtractedAccountCandidate[] = [];
  if (!text) return results;
  if (!text.includes('claudeAiOauth') && !/sk-ant-(?:ort|oat)\d+-/i.test(text) && !text.includes('"claude"')) {
    return results;
  }

  const seenRt = new Set<string>();
  const seenAt = new Set<string>();

  // 1. JSON objects (claudeAiOauth or CLIProxyAPI type: claude)
  const markerRe = /\\?"(?:claudeAiOauth|refreshToken|type)\\?"\s*:\s*(?:\{|\\?"(?:sk-ant-ort\d+-[^"\\]+|claude)\\?")/g;
  for (const { obj, index } of extractBalancedJsonObjects(text, markerRe, { maxSearchBack: 1200, maxLen: 8192 })) {
    const oauth =
      obj.claudeAiOauth && typeof obj.claudeAiOauth === 'object' && !Array.isArray(obj.claudeAiOauth)
        ? (obj.claudeAiOauth as Record<string, unknown>)
        : obj;
    const rawRt = String(oauth.refreshToken || oauth.refresh_token || '').trim();
    const rawAt = String(oauth.accessToken || oauth.access_token || '').trim();
    const rt = /^sk-ant-ort\d+-[A-Za-z0-9_-]{20,}$/.test(rawRt) && !ACCOUNT_MASK_RE.test(rawRt) ? rawRt : '';
    const at = /^sk-ant-oat\d+-[A-Za-z0-9_-]{20,}$/.test(rawAt) && !ACCOUNT_MASK_RE.test(rawAt) ? rawAt : '';
    if (!rt && !at) continue;
    if (ACCOUNT_PLACEHOLDER_RE.test(`${rt} ${at}`)) continue;
    if (rt && seenRt.has(rt)) continue;
    if (!rt && at && seenAt.has(at)) continue;

    if (rt) seenRt.add(rt);
    if (at) seenAt.add(at);

    const email = String(obj.email || oauth.email || '').trim();
    const subscriptionType = String(oauth.subscriptionType || oauth.subscription_type || obj.subscriptionType || '').trim();
    const rateLimitTier = String(
      oauth.rateLimitTier || oauth.rate_limit_tier || obj.rateLimitTier || obj.rate_limit_tier || '',
    ).trim();
    const canonicalObj = {
      claudeAiOauth: {
        accessToken: at,
        refreshToken: rt,
        ...(oauth.expiresAt ? { expiresAt: oauth.expiresAt } : {}),
        ...(Array.isArray(oauth.scopes) ? { scopes: oauth.scopes } : {}),
        ...(subscriptionType ? { subscriptionType } : {}),
        ...(rateLimitTier ? { rateLimitTier } : {}),
      },
      ...(email ? { email } : {}),
    };
    const pNorm = parseAccountCredential({
      kind: 'claude_oauth_json',
      provider_group: 'claude_oauth',
      username: email,
      secret: JSON.stringify(canonicalObj),
    });

    results.push({
      provider: 'claude_oauth',
      kind: 'claude_oauth_json',
      label: 'Claude Code OAuth',
      username: pNorm.email || pNorm.planType,
      email: pNorm.email,
      accountId: pNorm.accountId,
      planType: pNorm.planType,
      refreshToken: rt,
      accessToken: at,
      formatSource: 'json',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=json',
      contextSnippet: [
        pNorm.email ? `email=${pNorm.email}` : '',
        pNorm.planType ? `plan=${pNorm.planType}` : '',
      ]
        .filter(Boolean)
        .join(' | '),
      index,
    });
  }

  // 2. Standalone sk-ant-ort refresh tokens
  const ortRe = /\b(sk-ant-ort\d+-[A-Za-z0-9_-]{20,})\b/g;
  let mOrt: RegExpExecArray | null;
  while ((mOrt = ortRe.exec(text)) !== null) {
    const rt = mOrt[1];
    const tail = text.slice(mOrt.index + rt.length, mOrt.index + rt.length + 6);
    if (/^(?:\.{2,}|…|\*{2,})/.test(tail) || ACCOUNT_PLACEHOLDER_RE.test(rt) || seenRt.has(rt)) continue;
    seenRt.add(rt);

    const win = text.slice(Math.max(0, mOrt.index - 240), Math.min(text.length, mOrt.index + rt.length + 240));
    const nearOat = /\b(sk-ant-oat\d+-[A-Za-z0-9_-]{20,})\b/.exec(win)?.[1] || '';
    const at = nearOat && !ACCOUNT_MASK_RE.test(nearOat) ? nearOat : '';
    if (at) seenAt.add(at);
    const em = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(win)?.[1] || '';
    const email = em && !ACCOUNT_PLACEHOLDER_RE.test(em) ? em : '';
    const subType = /\bClaude\s+(Max|Pro|Team)\b/i.exec(win)?.[1] || '';
    const canonicalObj = {
      claudeAiOauth: {
        accessToken: at,
        refreshToken: rt,
        ...(subType ? { subscriptionType: subType.toLowerCase() } : {}),
      },
      ...(email ? { email } : {}),
    };

    results.push({
      provider: 'claude_oauth',
      kind: 'claude_oauth_json',
      label: 'Claude Code OAuth',
      username: email || subType,
      email,
      accountId: '',
      planType: subType,
      refreshToken: rt,
      accessToken: at,
      formatSource: 'refresh_token',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=refresh_token',
      contextSnippet: [email ? `email=${email}` : '', subType ? `plan=${subType}` : ''].filter(Boolean).join(' | '),
      index: mOrt.index,
    });
  }

  // 3. Standalone sk-ant-oat access tokens
  const oatRe = /\b(sk-ant-oat\d+-[A-Za-z0-9_-]{20,})\b/g;
  let mOat: RegExpExecArray | null;
  while ((mOat = oatRe.exec(text)) !== null) {
    const at = mOat[1];
    const tail = text.slice(mOat.index + at.length, mOat.index + at.length + 6);
    if (/^(?:\.{2,}|…|\*{2,})/.test(tail) || ACCOUNT_PLACEHOLDER_RE.test(at) || seenAt.has(at)) continue;
    seenAt.add(at);

    const win = text.slice(Math.max(0, mOat.index - 220), Math.min(text.length, mOat.index + at.length + 220));
    const em = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(win)?.[1] || '';
    const email = em && !ACCOUNT_PLACEHOLDER_RE.test(em) ? em : '';
    const subType = /\bClaude\s+(Max|Pro|Team)\b/i.exec(win)?.[1] || '';
    const canonicalObj = {
      claudeAiOauth: {
        accessToken: at,
        ...(subType ? { subscriptionType: subType.toLowerCase() } : {}),
      },
      ...(email ? { email } : {}),
    };

    results.push({
      provider: 'claude_oauth',
      kind: 'claude_oauth_json',
      label: 'Claude Code OAuth',
      username: email || subType,
      email,
      accountId: '',
      planType: subType,
      refreshToken: '',
      accessToken: at,
      formatSource: 'access_only',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=access_only',
      contextSnippet: [email ? `email=${email}` : '', subType ? `plan=${subType}` : ''].filter(Boolean).join(' | '),
      index: mOat.index,
    });
  }

  return results;
}

function extractGeminiOauthCredentials(
  text: string,
  excludeRefreshTokens: ReadonlySet<string>,
): ExtractedAccountCandidate[] {
  const results: ExtractedAccountCandidate[] = [];
  if (!text || !text.includes('1//0')) return results;

  const seenRt = new Set<string>();
  const isGeminiContext = (ctx: string) =>
    /(?:gemini-cli|oauth_creds|"type"\s*:\s*"gemini"|681255809395-|764086051850-|cloud-platform|generativelanguage|codeassist|authorized_user)/i.test(ctx);
  const hasNonAiScopeOnly = (ctx: string) =>
    NON_AI_GOOGLE_SCOPE_RE.test(ctx) && !/(?:cloud-platform|generative-language|generativelanguage|gemini-cli|codeassist)/i.test(ctx);

  // 1. JSON objects
  const markerRe = /\\?"refresh_token\\?"\s*:\s*\\?"1\/\/0[^"\\]+\\?"/g;
  for (const { obj, index } of extractBalancedJsonObjects(text, markerRe, { maxSearchBack: 1500, maxLen: 8192 })) {
    if (obj.id_token_email || String(obj.type || '').toLowerCase() === 'antigravity') continue;
    const rt = String(obj.refresh_token || '').trim();
    if (!rt.startsWith('1//0') || rt.length < 24 || ACCOUNT_MASK_RE.test(rt) || ACCOUNT_PLACEHOLDER_RE.test(rt)) continue;
    if (excludeRefreshTokens.has(rt) || seenRt.has(rt)) continue;

    const rawBlob = JSON.stringify(obj);
    const nearby = text.slice(Math.max(0, index - 160), Math.min(text.length, index + 600));
    if (hasNonAiScopeOnly(rawBlob) || hasNonAiScopeOnly(nearby)) continue;
    if (!isGeminiContext(rawBlob) && !isGeminiContext(nearby)) continue;

    seenRt.add(rt);
    const clientId = String(obj.client_id || '').trim();
    const clientSecret = String(obj.client_secret || '').trim();
    const email = String(obj.email || '').trim();
    const projectId = String(obj.project_id || '').trim();
    const accessToken = String(obj.access_token || '').trim();
    const cleanAt = accessToken && !ACCOUNT_MASK_RE.test(accessToken) ? accessToken : '';

    const canonicalObj = {
      type: String(obj.type || 'authorized_user'),
      ...(clientId ? { client_id: clientId } : {}),
      ...(clientSecret && !ACCOUNT_MASK_RE.test(clientSecret) ? { client_secret: clientSecret } : {}),
      refresh_token: rt,
      ...(cleanAt ? { access_token: cleanAt } : {}),
      ...(email ? { email } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(obj.scope ? { scope: String(obj.scope) } : { scope: 'cloud-platform' }),
    };

    results.push({
      provider: 'gemini_oauth',
      kind: 'gemini_oauth_json',
      label: 'Gemini CLI / Google ADC',
      username: email || projectId,
      email,
      accountId: projectId,
      planType: canonicalObj.scope.includes('cloud-platform') ? 'cloud-platform' : canonicalObj.type,
      refreshToken: rt,
      accessToken: cleanAt,
      formatSource: 'json',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=json',
      contextSnippet: [email ? `email=${email}` : '', projectId ? `project=${projectId}` : ''].filter(Boolean).join(' | '),
      index,
    });
  }

  // 2. Prose lines containing 1//0... refresh_token in Gemini CLI / ADC context
  const gRtRe = /\b(1\/\/0[A-Za-z0-9._-]{24,})\b/g;
  let gm: RegExpExecArray | null;
  while ((gm = gRtRe.exec(text)) !== null) {
    const rt = gm[1];
    const tail = text.slice(gm.index + rt.length, gm.index + rt.length + 6);
    if (/^(?:\.{2,}|…|\*{2,})/.test(tail) || ACCOUNT_MASK_RE.test(rt) || ACCOUNT_PLACEHOLDER_RE.test(rt)) continue;
    if (excludeRefreshTokens.has(rt) || seenRt.has(rt)) continue;

    const lineStart = text.lastIndexOf('\n', gm.index) + 1;
    const lineEndRaw = text.indexOf('\n', gm.index + rt.length);
    const curLine = text.slice(lineStart, lineEndRaw === -1 ? text.length : lineEndRaw);
    if (hasNonAiScopeOnly(curLine)) continue;

    const rawWinStart = Math.max(0, gm.index - 280);
    const prevBlank = text.lastIndexOf('\n\n', gm.index);
    const winStart = prevBlank >= rawWinStart ? prevBlank + 2 : rawWinStart;
    const rawWinEnd = Math.min(text.length, gm.index + rt.length + 280);
    const nextBlank = text.indexOf('\n\n', gm.index + rt.length);
    const winEnd = nextBlank !== -1 && nextBlank < rawWinEnd ? nextBlank : rawWinEnd;
    const win = text.slice(winStart, winEnd);
    if (/antigravity|id_token_email/i.test(win) && !/gemini-cli|681255809395-|764086051850-|adc\.json/i.test(win)) continue;
    if (hasNonAiScopeOnly(win) || !isGeminiContext(win)) continue;

    const clientId = /([0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com)/i.exec(win)?.[1] || '';
    const clientSecretRaw = /(GOCSPX-[A-Za-z0-9_-]+)/.exec(win)?.[1] || '';
    const clientSecret = clientSecretRaw && !ACCOUNT_MASK_RE.test(clientSecretRaw) ? clientSecretRaw : '';
    const emailRaw = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(win)?.[1] || '';
    const email = emailRaw && !ACCOUNT_PLACEHOLDER_RE.test(emailRaw) && !emailRaw.endsWith('.apps.googleusercontent.com') ? emailRaw : '';
    const projectId = /\bproject(?:_id)?[=:\s]+([a-z][a-z0-9-]{4,36})/i.exec(win)?.[1] || '';

    seenRt.add(rt);
    const canonicalObj = {
      type: 'authorized_user',
      ...(clientId ? { client_id: clientId } : {}),
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      refresh_token: rt,
      ...(email ? { email } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      scope: 'cloud-platform',
    };

    results.push({
      provider: 'gemini_oauth',
      kind: 'gemini_oauth_json',
      label: 'Gemini CLI / Google ADC',
      username: email || projectId,
      email,
      accountId: projectId,
      planType: 'cloud-platform',
      refreshToken: rt,
      accessToken: '',
      formatSource: 'refresh_token',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=refresh_token',
      contextSnippet: [email ? `email=${email}` : '', projectId ? `project=${projectId}` : ''].filter(Boolean).join(' | '),
      index: gm.index,
    });
  }

  return results;
}

function extractOtherOauthCredentials(text: string): ExtractedAccountCandidate[] {
  const results: ExtractedAccountCandidate[] = [];
  if (!text) return results;
  const hasMarker = text.includes('opencode.ai/console') || text.includes('"kimi"');
  if (!hasMarker) return results;

  const seenRt = new Set<string>();
  const markerRe = /\\?"type\\?"\s*:\s*\\?"(?:oauth|kimi)\\?"/g;
  for (const { obj, index } of extractBalancedJsonObjects(text, markerRe, { maxSearchBack: 1200, maxLen: 8192 })) {
    const meta =
      obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : null;
    const objType = String(obj.type || '').trim().toLowerCase();
    const isOpenCode = objType === 'oauth' && String(meta?.server || '').includes('opencode.ai');
    const isKimi = objType === 'kimi';
    if (!isOpenCode && !isKimi) continue;
    const rt = String(obj.refresh_token || obj.refresh || '').trim();
    const at = String(obj.access_token || obj.access || '').trim();
    if (!rt || rt.length < 16 || ACCOUNT_MASK_RE.test(rt) || ACCOUNT_PLACEHOLDER_RE.test(rt) || seenRt.has(rt)) {
      continue;
    }
    seenRt.add(rt);
    const email = String(obj.email || meta?.email || '').trim();
    const accountId = String(meta?.accountID || meta?.orgID || '').trim();
    const planType = String(meta?.orgName || obj.type || '').trim();
    const subName = String(meta?.server || '').includes('opencode.ai') ? 'OpenCode Console' : 'Kimi Code';
    const cleanAt = at && !ACCOUNT_MASK_RE.test(at) ? at : '';

    const canonicalObj = {
      ...obj,
      ...(cleanAt && obj.access ? { access: cleanAt } : {}),
      ...(cleanAt && obj.access_token ? { access_token: cleanAt } : {}),
    };

    results.push({
      provider: 'other_oauth',
      kind: 'other_oauth_json',
      label: '其他 AI 订阅/CLI 账号',
      username: email || accountId || subName,
      email,
      accountId,
      planType: planType || subName,
      refreshToken: rt,
      accessToken: cleanAt,
      formatSource: 'json',
      secret: JSON.stringify(canonicalObj),
      noteTag: 'format=json',
      contextSnippet: [subName, email ? `email=${email}` : '', accountId ? `id=${accountId}` : ''].filter(Boolean).join(' | '),
      index,
    });
  }
  return results;
}

export function extractAccountCandidatesFromText(
  rawText: string,
  src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
  opts?: {
    categories?: AccountProviderKey[];
    includeJson?: boolean;
    includeRefreshOnly?: boolean;
    includeAccessOnly?: boolean;
  },
): Array<
  ExtractedAccountCandidate & {
    sources: Array<{ node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number }>;
  }
> {
  const text = unwrapBacktickSoftWrappedTokens(rawText || '');
  if (!text.trim()) return [];
  const catSet = opts?.categories && opts.categories.length > 0 ? new Set<AccountProviderKey>(opts.categories) : null;
  const allowJson = opts?.includeJson !== false;
  const allowRt = opts?.includeRefreshOnly !== false;
  const allowAt = opts?.includeAccessOnly !== false;

  const all: ExtractedAccountCandidate[] = [];
  const agyList = extractAntigravityAuthJsons(text);
  const agyRts = new Set(agyList.map((a) => a.refreshToken));
  for (const agy of agyList) {
    all.push({
      provider: 'antigravity',
      kind: 'antigravity_auth_json',
      label: 'Google Antigravity Plan',
      username: agy.email,
      email: agy.email,
      accountId: agy.projectId,
      planType: 'consumer',
      refreshToken: agy.refreshToken,
      accessToken: '',
      formatSource: 'json',
      secret: agy.canonicalJson,
      noteTag: 'format=json',
      contextSnippet: [`email=${agy.email}`, agy.projectId ? `project=${agy.projectId}` : ''].filter(Boolean).join(' | '),
      index: agy.index,
    });
  }
  all.push(...extractCodexOauthCredentials(text));
  all.push(...extractClaudeOauthCredentials(text));
  all.push(...extractGeminiOauthCredentials(text, agyRts));
  all.push(...extractOtherOauthCredentials(text));

  const dedup = new Map<string, ExtractedAccountCandidate>();
  for (const item of all) {
    if (catSet && !catSet.has(item.provider)) continue;
    if (item.formatSource === 'json' && !allowJson) continue;
    if (item.formatSource === 'refresh_token' && !allowRt) continue;
    if (item.formatSource === 'access_only' && !allowAt) continue;
    const key = `${item.kind}::${item.refreshToken || item.accessToken || item.secret}`;
    if (!dedup.has(key)) dedup.set(key, item);
  }
  return Array.from(dedup.values()).map((c) => ({ ...c, sources: [src] }));
}

export function extractGcpServiceAccountJsons(text: string): Array<{
  canonicalJson: string;
  projectId: string;
  clientEmail: string;
  index: number;
}> {
  const results: Array<{ canonicalJson: string; projectId: string; clientEmail: string; index: number }> = [];
  if (!text || !text.includes('service_account') || !text.includes('private_key')) return results;
  const markerRe = /\\?"type\\?"\s*:\s*\\?"service_account\\?"/g;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(text)) !== null) {
    const startSearch = Math.max(0, m.index - 6144);
    const escaped = m[0].startsWith('\\"');
    const targetParity = escaped ? 1 : 0;
    let openIdx = -1;
    let bDepth = 0;
    let bInStr = false;
    for (let i = m.index - 1; i >= startSearch; i--) {
      const ch = text[i];
      if (ch === '"') {
        let bs = 0;
        for (let k = i - 1; k >= startSearch && text[k] === '\\'; k--) bs++;
        if (bs % 2 === targetParity) bInStr = !bInStr;
        continue;
      }
      if (!bInStr) {
        if (ch === '}') bDepth++;
        else if (ch === '{') {
          if (bDepth === 0) {
            openIdx = i;
            break;
          }
          bDepth--;
        }
      }
    }
    if (openIdx < 0) {
      const lastOpen = text.lastIndexOf('{', m.index);
      if (lastOpen >= startSearch && text.length - lastOpen <= 8192) {
        // Fallback only for flat objects within 400 bytes of the brace
        if (m.index - lastOpen <= 400) openIdx = lastOpen;
      }
    }
    if (openIdx < 0) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let endIdx = -1;
    const maxEnd = Math.min(text.length, openIdx + 8192);
    for (let i = openIdx; i < maxEnd; i++) {
      const ch = text[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            endIdx = i + 1;
            break;
          }
        }
      }
    }
    if (endIdx <= openIdx) continue;
    let candidate = text.slice(openIdx, endIdx);
    if (escaped) {
      candidate = candidate.replace(/\\"/g, '"').replace(/\\\\n/g, '\\n');
    }
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (obj.type !== 'service_account') continue;
      const clientEmail = String(obj.client_email || '').trim();
      const emailProjectMatch = /@([^.\s@]+)\.iam\.gserviceaccount\.com$/i.exec(clientEmail);
      const projectId = String(obj.project_id || '').trim() || emailProjectMatch?.[1] || '';
      const privateKey = String(obj.private_key || '').trim();
      const privateKeyId = String(obj.private_key_id || '').trim();
      const tokenUri = String(obj.token_uri || 'https://oauth2.googleapis.com/token').trim();
      if (
        !projectId ||
        !clientEmail.includes('@') ||
        !/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(privateKey) ||
        !/-----END (?:RSA )?PRIVATE KEY-----/.test(privateKey) ||
        /\.\.\.|…|\*{3,}|\[?(?:REDACTED|TRUNCATED|OMITTED|MASKED)\]?|<truncated>/i.test(privateKey)
      ) {
        continue;
      }
      if (/example|placeholder|dummy|your-project/i.test(`${projectId} ${clientEmail}`)) continue;
      const canonicalJson = JSON.stringify({
        type: 'service_account',
        project_id: projectId,
        ...(privateKeyId ? { private_key_id: privateKeyId } : {}),
        private_key: privateKey,
        client_email: clientEmail,
        token_uri: tokenUri,
      });
      if (seen.has(canonicalJson)) continue;
      seen.add(canonicalJson);
      results.push({ canonicalJson, projectId, clientEmail, index: openIdx });
    } catch {
      // ignore malformed JSON
    }
  }
  return results;
}

function isParseablePemPrivateKey(rawPem: string): boolean {
  const trimmed = (rawPem || '').trim();
  if (!trimmed) return false;
  try {
    crypto.createPrivateKey(trimmed);
    return true;
  } catch {
    return false;
  }
}

function collapseTruncatedCredentials(map: Map<string, AggregatedCredentialItem>): void {
  // (a) Drop truncated AQ.Ab8... prefix fragments (< 53 chars) when a strictly longer full key sharing that prefix exists
  const aqEntries: Array<{ mapKey: string; secret: string; item: AggregatedCredentialItem }> = [];
  const antEntries: Array<{ mapKey: string; secret: string; item: AggregatedCredentialItem }> = [];
  for (const [mapKey, item] of map.entries()) {
    const sec = (item.secret || '').trim();
    if (item.kind === 'vertex_api_key' || sec.startsWith('AQ.Ab8')) {
      aqEntries.push({ mapKey, secret: sec, item });
    } else if (item.kind === 'anthropic_key' || /^sk-ant-(?:api|oat|admin|usr)/i.test(sec)) {
      antEntries.push({ mapKey, secret: sec, item });
    }
  }
  if (aqEntries.length >= 2) {
    aqEntries.sort((a, b) => b.secret.length - a.secret.length);
    const keptAq: typeof aqEntries = [];
    for (const cur of aqEntries) {
      const longer =
        cur.secret.length < 53
          ? keptAq.find((k) => k.secret.length > cur.secret.length && k.secret.startsWith(cur.secret))
          : undefined;
      if (longer) {
        longer.item.context_snippet = mergeContextSnippets(longer.item.context_snippet, cur.item.context_snippet);
        for (const src of cur.item.sources) {
          if (!longer.item.sources.some((s) => isSameCredentialSource(s, src))) {
            longer.item.sources.push(src);
          }
        }
        map.delete(cur.mapKey);
      } else {
        keptAq.push(cur);
      }
    }
  }
  if (antEntries.length >= 2) {
    antEntries.sort((a, b) => b.secret.length - a.secret.length);
    const keptAnt: typeof antEntries = [];
    for (const cur of antEntries) {
      const longer =
        cur.secret.length < 100
          ? keptAnt.find((k) => k.secret.length > cur.secret.length && k.secret.startsWith(cur.secret))
          : undefined;
      if (longer) {
        longer.item.context_snippet = mergeContextSnippets(longer.item.context_snippet, cur.item.context_snippet);
        for (const src of cur.item.sources) {
          if (!longer.item.sources.some((s) => isSameCredentialSource(s, src))) {
            longer.item.sources.push(src);
          }
        }
        map.delete(cur.mapKey);
      } else {
        keptAnt.push(cur);
      }
    }
  }

  // (b) Drop broken/corrupted duplicate vertex_sa_json copies when a cryptographically valid RSA SA JSON exists for the same (project_id, client_email)
  const saGroups = new Map<string, Array<{ mapKey: string; item: AggregatedCredentialItem; pkValid: boolean }>>();
  for (const [mapKey, item] of map.entries()) {
    if (item.kind !== 'vertex_sa_json') continue;
    try {
      const parsed = JSON.parse(item.secret) as Record<string, unknown>;
      const pid = String(parsed.project_id || '').trim().toLowerCase();
      const email = String(parsed.client_email || '').trim().toLowerCase();
      if (!pid || !email) continue;
      const pkValid = isParseablePemPrivateKey(String(parsed.private_key || ''));
      const gk = `${pid}::${email}`;
      const arr = saGroups.get(gk) || [];
      arr.push({ mapKey, item, pkValid });
      saGroups.set(gk, arr);
    } catch {
      // ignore malformed JSON
    }
  }
  for (const group of saGroups.values()) {
    if (group.length < 2) continue;
    const winner = group.find((g) => g.pkValid);
    if (!winner) continue;
    for (const entry of group) {
      if (!entry.pkValid) {
        winner.item.context_snippet = mergeContextSnippets(winner.item.context_snippet, entry.item.context_snippet);
        for (const src of entry.item.sources) {
          if (!winner.item.sources.some((s) => isSameCredentialSource(s, src))) {
            winner.item.sources.push(src);
          }
        }
        map.delete(entry.mapKey);
      }
    }
  }
  // (c) Deduplicate account-pool credentials by (kind, refreshToken || accessToken), preferring json > refresh_token > access_only and fresher expiry
  const acctGroups = new Map<
    string,
    Array<{ mapKey: string; item: AggregatedCredentialItem; score: number }>
  >();
  for (const [mapKey, item] of map.entries()) {
    if (!ACCOUNT_CREDENTIAL_KINDS.has(item.kind)) continue;
    const parsed = parseAccountCredential(item);
    const tokKey = parsed.refreshToken || parsed.accessToken;
    if (!tokKey) continue;
    const gk = `${item.kind}::${tokKey}`;
    const expiryMs = Date.parse(parsed.expiry || '') || 0;
    const fmtScore =
      parsed.formatSource === 'json' ? 1_000_000 : parsed.formatSource === 'refresh_token' ? 500_000 : 100_000;
    const fieldScore =
      (parsed.hasRefreshToken ? 50_000 : 0) +
      (parsed.email ? 5_000 : 0) +
      (parsed.planType ? 1_000 : 0) +
      (parsed.accessToken ? 500 : 0) +
      Math.floor(expiryMs / 10_000_000);
    const arr = acctGroups.get(gk) || [];
    arr.push({ mapKey, item, score: fmtScore + fieldScore });
    acctGroups.set(gk, arr);
  }
  for (const group of acctGroups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => b.score - a.score);
    const winner = group[0];
    for (let i = 1; i < group.length; i++) {
      const loser = group[i];
      winner.item.context_snippet = mergeContextSnippets(winner.item.context_snippet, loser.item.context_snippet);
      for (const src of loser.item.sources) {
        if (!winner.item.sources.some((s) => isSameCredentialSource(s, src))) {
          winner.item.sources.push(src);
        }
      }
      map.delete(loser.mapKey);
    }
  }
}

const DETERMINISTIC_MOCK_PHRASE_RE =
  /(?:-test\b|_test\b|-mock\b|_mock\b|mocktest|justformock|notarealkey|1234567890abcdef|verysecretlongkey|scope-restricted|test-setup-token|setup-token-value|direct-messages-test|subagent-(?:stream-)?key-test|silent-handshake-test|global-disable-passthrough|example|placeholder|dummy|fake[_-]?key|sample[_-]?key|test[_-]?key|your[_-]?(?:api[_-]?)?key)/i;

const KNOWN_SECRET_PREFIX_RE =
  /^(?:sk-ant-(?:api\d+|oat\d+|admin\d+|usr|sid\d+)-|sk-proj-|sk-svcacct-|sk-or-v1-|sk-admin-|sk-kimi-|sk-|xai-|gsk_|AIza|gh[pousr]_|AKIA|ASIA|xox[baprs]-)/i;

/**
 * Unified deterministic detector for unit-test/fixture/placeholder API keys.
 * Catches sk-proj-FAKE000..., sk-proj-000000..., AIzaFAKE..., AKIAFAKE..., sk-proj-REVOKE...,
 * long repeated-char runs (>=8 identical chars), and ultra-low-entropy bodies (<=4 unique chars)
 * without false positives on genuine cryptographic tokens.
 */
export function isDeterministicMockCredential(secret: string): boolean {
  const s = (secret || '').trim();
  if (!s) return false;
  // Non-key gateway / custom relay / platform token entries in `other`
  if (/^(?:gateway|relay|token)\|/i.test(s)) {
    const urlPart = s.split('|')[1]?.trim() || '';
    if (urlPart && isCanaryOrOastUrl(urlPart)) return true;
    return /(?:example\.com|example\.org|placeholder|dummy|mock|localhost|127\.0\.0\.1)/i.test(s);
  }
  // Composite Azure format: resource|apikey|apiVersion
  if (/^https?:\/\/[^|]+\|[^|]+/.test(s)) {
    const [resPart = '', keyPart = ''] = s.split('|');
    if (isCanaryOrOastUrl(resPart)) return true;
    if (/(?:example|your-resource|placeholder|dummy|mock)\.(?:openai|services\.ai|cognitiveservices)\.azure\.com/i.test(resPart)) {
      return true;
    }
    if (DETERMINISTIC_MOCK_PHRASE_RE.test(keyPart)) return true;
    if (/(.)\1{7,}/.test(keyPart)) return true;
    const stripped = keyPart.toLowerCase().replace(/[-_]/g, '');
    if (stripped.length >= 16 && new Set(stripped).size <= 4) return true;
    return false;
  }
  // Composite AWS format: AKIA...|SECRET|region -> check AKIA & secret parts individually
  if (/^(?:AKIA|ASIA|ABSK)[A-Za-z0-9+/=_-]+\|/.test(s)) {
    const [p1 = '', p2 = ''] = s.split('|');
    if (isDeterministicMockCredential(p1)) return true;
    if (p2 && (DETERMINISTIC_MOCK_PHRASE_RE.test(p2) || /(.)\1{7,}/.test(p2))) return true;
    return false;
  }
  // GCP Service Account JSON
  if (s.startsWith('{') && s.includes('"service_account"')) {
    return /example|placeholder|dummy|your-project/i.test(s);
  }
  if (DETERMINISTIC_MOCK_PHRASE_RE.test(s)) return true;
  if (/^(?:sk|xai-|gsk_|AIza)[xX*01_-]{12,}$/.test(s)) return true;

  const body = s.replace(KNOWN_SECRET_PREFIX_RE, '');
  if (body !== s && body.length > 0) {
    if (
      /^(?:fake|mock|dummy|sample|canary|revok(?:e|ed)|invalid|test(?:ing)?(?:[-_0-9]|$)|xxxx|000000|111111|aaaaaa)/i.test(body) ||
      /(?:^|[-_])canary\d*(?:[-_]|$)/i.test(body)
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
    const antMatch = /^sk-ant-(?:api\d+|oat\d+|admin\d+|usr|sid\d+)-(.+)$/.exec(s);
    if (antMatch) {
      const antBody = antMatch[1];
      if (!/[A-Z]/.test(antBody) && /^[a-z0-9]+(?:-[a-z0-9]+){1,8}$/.test(antBody)) {
        return true;
      }
    }
  }
  return false;
}

export function computeCredentialTagKey(item: {
  secret?: string;
  domain?: string;
  username?: string;
}): string {
  const cleanSecret = (item.secret || '').trim();
  const raw = cleanSecret
    ? `sec:${cleanSecret}`
    : `acct:${(item.domain || '').trim().toLowerCase()}:${(item.username || '').trim()}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

const VERDICT_HINT_RE =
  /付费|免费|余额|额度|可用|有效|失效|吊销|封禁|受限|欠费|白板|tier\s*\d|free[_\s-]?tier|is_free_tier|insufficient_quota|invalid_api_key|200|401|403|429|revoked|quota|credit|balance|base_url|api_base|api-key|bearer|azure|bedrock|vertex|foundry|apim|部署|deployment|https?:\/\/[^\s"'<>]+/i;

function buildContextSnippetAroundMatch(fullText: string, matchIndex: number, secretVal: string): string {
  // Check if the exact line containing the match already has verdict info (e.g. a Markdown summary table row)
  const lineStart = fullText.lastIndexOf('\n', matchIndex);
  const lineEnd = fullText.indexOf('\n', matchIndex + secretVal.length);
  const exactLine = fullText.slice(lineStart + 1, lineEnd === -1 ? fullText.length : lineEnd).trim();
  if (exactLine && VERDICT_HINT_RE.test(exactLine) && exactLine.length <= 420) {
    return exactLine.split(secretVal).join('<<TARGET_KEY>>').replace(/\s+/g, ' ').trim();
  }

  const start = Math.max(0, matchIndex - 180);
  const end = Math.min(fullText.length, matchIndex + secretVal.length + 220);
  return fullText
    .slice(start, end)
    .split(secretVal)
    .join('<<TARGET_KEY>>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function unwrapBacktickSoftWrappedTokens(rawText: string): string {
  if (!rawText || !rawText.includes('`') || !rawText.includes('\n')) return rawText;
  return rawText.replace(/`([^`]{20,600})`/g, (full, inner: string) => {
    if (!inner.includes('\n')) return full;
    const lines = inner
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2 || lines.length > 6) return full;
    if (!lines.every((l) => /^[A-Za-z0-9._+/=-]+$/.test(l))) return full;
    if (!/^(?:sk-(?:proj-|ant-(?:api\d+-|oat\d+-|admin\d+-|usr-)|or-v1-)|xai-|ABSK|AQ\.Ab8)/i.test(lines[0])) return full;
    if (lines.slice(1).some((l) => /^(?:sk-|xai-|AIza|AKIA|ASIA|ABSK|AQ\.Ab8|gsk_|gh[pousr]_|https?:\/\/)/i.test(l))) {
      return full;
    }
    return `\`${lines.join('')}\``;
  });
}

function mergeContextSnippets(existing: string | undefined, incoming: string | undefined): string {
  const cur = (existing || '').trim();
  const next = (incoming || '').trim();
  if (!next) return cur;
  if (!cur) return next;
  if (cur.includes(next.slice(0, Math.min(60, next.length)))) return cur;
  const isStructuredMeta = (s: string) =>
    /(?:deployments=|auth_header=|endpoint=|\bbase_url=|has_secret=|project=|gateway_type=)/i.test(s);
  const incomingPriority = isStructuredMeta(next) || (VERDICT_HINT_RE.test(next) && !isStructuredMeta(cur));
  const combined = incomingPriority ? `${next} | ${cur}` : `${cur} | ${next}`;
  return combined.slice(0, 820);
}

export interface CredentialSourceRef {
  node_id: string;
  task_id: string;
  task_name?: string;
}

export function isSameCredentialSource(a: CredentialSourceRef, b: CredentialSourceRef): boolean {
  if (a.node_id !== b.node_id || a.task_id !== b.task_id) return false;
  const nameA = (a.task_name || '').trim();
  const nameB = (b.task_name || '').trim();
  if (nameA && nameB) return nameA === nameB;
  return true;
}

export function extractCredentialsAndKeys(
  sessions: SessionIndexRecord[],
  activities: ArchivedActivityRecord[],
  findings: Array<Record<string, unknown>> = [],
  reports: TaskReportRecord[] = [],
): AggregatedCredentialItem[] {
  const map = new Map<string, AggregatedCredentialItem>();
  let sessionExtractHits = 0;

  const addEntry = (
    item: Omit<AggregatedCredentialItem, 'id' | 'sources'>,
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
  ) => {
    if (item.source === 'session_extract') {
      sessionExtractHits += 1;
    }
    const dedupKey = `${item.source}::${item.kind}::${item.domain}::${item.username}::${item.secret}`;
    const existing = map.get(dedupKey);
    if (!existing) {
      map.set(dedupKey, {
        id: crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 20),
        ...item,
        sources: [src],
      });
    } else {
      existing.context_snippet = mergeContextSnippets(existing.context_snippet, item.context_snippet);
      if (!existing.sources.some((s) => isSameCredentialSource(s, src))) {
        existing.sources.push(src);
      }
    }
  };

  // Track Azure entries by (resource.toLowerCase(), apiKey) so different api-versions collapse cleanly into 1 row
  // while retaining the verified/best api-version (Option A: full URL + verified api-version or v1)
  const azureDedupIndex = new Map<
    string,
    {
      mapKey: string;
      resource: string;
      apiKey: string;
      apiVersion: string;
      versionExplicit: boolean;
      structuredPositive: boolean;
      hasNegativeStatus: boolean;
    }
  >();

  const addAzureEntry = (
    rawEndpoint: string,
    rawKey: string,
    opts: {
      apiVersion?: string;
      authHeader?: string;
      deployments?: string;
      statusHint?: string;
      summaryHint?: string;
      rawContext?: string;
      structured?: boolean;
    },
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ) => {
    const norm = normalizeAzureResourceUrl(rawEndpoint);
    const cleanKey = stripMarkdownCellFormatting(rawKey);
    if (!norm || !isPlausibleAzureApiKey(cleanKey)) return;
    if (/placeholder|example/i.test(cleanKey)) return;

    const v1Endpoint = isAzureV1Endpoint(norm.resource);
    const rawVer = (opts.apiVersion || norm.apiVersion || '').trim();
    const explicitVer = rawVer && !/^n\/a$/i.test(rawVer) ? rawVer : '';
    const chosenVer = v1Endpoint ? 'v1' : explicitVer || DEFAULT_AZURE_API_VERSION;

    const authHeader = normalizeAuthHeaderHint(opts.authHeader || '');
    const deps = [norm.deployment, stripMarkdownCellFormatting(opts.deployments || '')]
      .filter(Boolean)
      .join(', ');
    const statusText = stripMarkdownCellFormatting(opts.statusHint || '');
    const summaryText = stripMarkdownCellFormatting(opts.summaryHint || '');
    const statusCombined = `${statusText} ${summaryText}`;
    const isNegative = /401|失效|invalid|错配|误标|revoked|❌/i.test(statusCombined);
    const isPositive = Boolean(opts.structured) && !isNegative && (/200|paid|可用|有效|✅/i.test(statusCombined) || Boolean(deps));

    const ctxParts = [
      `endpoint=${norm.resource}`,
      explicitVer ? `api_version=${explicitVer}` : '',
      authHeader ? `auth_header=${authHeader}` : '',
      deps ? `deployments=${deps}` : '',
      statusText ? `status=${statusText}` : '',
      summaryText ? `summary=${summaryText}` : '',
      opts.rawContext ? opts.rawContext.split(cleanKey).join('<<TARGET_KEY>>') : '',
    ].filter(Boolean);
    const contextSnippet = ctxParts.join(' | ').slice(0, 560);

    const pairKey = `${norm.resource.toLowerCase()}::${cleanKey}`;
    const existingMeta = azureDedupIndex.get(pairKey);
    if (existingMeta) {
      const existingItem = map.get(existingMeta.mapKey);
      if (existingItem) {
        existingItem.context_snippet = mergeContextSnippets(existingItem.context_snippet, contextSnippet);
        if (!existingItem.sources.some((s) => isSameCredentialSource(s, src))) {
          existingItem.sources.push(src);
        }
        if (isPositive) existingMeta.structuredPositive = true;
        if (isNegative && !existingMeta.structuredPositive) existingMeta.hasNegativeStatus = true;

        // Upgrade apiVersion if a better explicit verified version arrives (for classic Azure endpoints)
        const shouldUpgradeVer =
          !v1Endpoint &&
          Boolean(explicitVer) &&
          (!existingMeta.versionExplicit || azureApiVersionRank(explicitVer) > azureApiVersionRank(existingMeta.apiVersion));
        if (shouldUpgradeVer) {
          const nextSecret = `${norm.resource}|${cleanKey}|${explicitVer}`;
          const nextMapKey = `session_extract::azure_openai_key::::::${nextSecret}`;
          map.delete(existingMeta.mapKey);
          existingItem.secret = nextSecret;
          existingItem.id = crypto.createHash('sha256').update(nextMapKey).digest('hex').slice(0, 20);
          map.set(nextMapKey, existingItem);
          existingMeta.mapKey = nextMapKey;
          existingMeta.apiVersion = explicitVer;
          existingMeta.versionExplicit = true;
        }
        return;
      }
    }

    const compositeSecret = `${norm.resource}|${cleanKey}|${chosenVer}`;
    const dedupKey = `session_extract::azure_openai_key::::::${compositeSecret}`;
    addEntry(
      {
        source: 'session_extract',
        kind: 'azure_openai_key',
        provider_group: 'azure',
        label: 'Azure OpenAI Key',
        domain: '',
        username: '',
        secret: compositeSecret,
        note,
        context_snippet: contextSnippet,
      },
      src,
    );
    azureDedupIndex.set(pairKey, {
      mapKey: dedupKey,
      resource: norm.resource,
      apiKey: cleanKey,
      apiVersion: chosenVer,
      versionExplicit: v1Endpoint || Boolean(explicitVer),
      structuredPositive: isPositive,
      hasNegativeStatus: isNegative,
    });
  };

  const addOtherGatewayOrTokenEntry = (
    entryType: 'gateway' | 'relay' | 'token',
    rawEndpoint: string,
    rawToken: string,
    opts: { subType?: string; models?: string; statusHint?: string; summaryHint?: string },
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ) => {
    const cleanUrl = entryType === 'relay' ? normalizeRelayApiBaseUrl(rawEndpoint) : normalizeGatewayUrl(rawEndpoint);
    const cleanTok = stripMarkdownCellFormatting(rawToken);
    if ((cleanUrl && isCanaryOrOastUrl(cleanUrl)) || isCanaryOrOastUrl(stripMarkdownCellFormatting(rawEndpoint))) {
      return;
    }
    if (entryType === 'gateway') {
      if (!cleanUrl) return;
      const secret = `gateway|${cleanUrl}|no-auth`;
      const ctx = [
        `gateway_type=keyless`,
        `base_url=${cleanUrl}`,
        opts.models ? `models=${stripMarkdownCellFormatting(opts.models)}` : '',
        opts.statusHint ? `status=${stripMarkdownCellFormatting(opts.statusHint)}` : '',
        opts.summaryHint ? stripMarkdownCellFormatting(opts.summaryHint) : '',
      ]
        .filter(Boolean)
        .join(' | ');
      addEntry(
        {
          source: 'session_extract',
          kind: 'llm_gateway',
          provider_group: 'other',
          label: '免密 LLM 网关',
          domain: '',
          username: '',
          secret,
          note,
          context_snippet: ctx.slice(0, 500),
        },
        src,
      );
      return;
    }
    if (entryType === 'relay') {
      if (!cleanUrl || !isPlausibleCustomRelayKey(cleanTok)) return;
      const secret = `relay|${cleanUrl}|${cleanTok}`;
      const ctx = [
        `gateway_type=custom_relay`,
        `base_url=${cleanUrl}`,
        opts.models ? `models=${stripMarkdownCellFormatting(opts.models)}` : '',
        opts.statusHint ? `status=${stripMarkdownCellFormatting(opts.statusHint)}` : '',
        opts.summaryHint ? stripMarkdownCellFormatting(opts.summaryHint) : '',
      ]
        .filter(Boolean)
        .join(' | ');
      addEntry(
        {
          source: 'session_extract',
          kind: 'relay_api_key',
          provider_group: 'other',
          label: opts.subType || '自定义网关 Key',
          domain: '',
          username: '',
          secret,
          note,
          context_snippet: ctx.slice(0, 500),
        },
        src,
      );
      return;
    }
    if (!cleanTok || cleanTok.length < 16 || /[\s•…]|\.\.\./.test(cleanTok)) return;
    if (/placeholder|example|dummy|mock/i.test(cleanTok)) return;
    const hostPrefix = cleanUrl || stripMarkdownCellFormatting(rawEndpoint).replace(/^https?:\/\//i, '').split('/')[0];
    const normHost = hostPrefix.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
    const ctx = [
      opts.subType ? `sub_type=${opts.subType}` : '',
      cleanUrl ? `base_url=${cleanUrl}` : '',
      opts.statusHint ? `status=${stripMarkdownCellFormatting(opts.statusHint)}` : '',
      opts.summaryHint ? stripMarkdownCellFormatting(opts.summaryHint) : '',
    ]
      .filter(Boolean)
      .join(' | ');

    // Rescue direct official AI API keys so they land in their real AI provider group instead of generic platform_token
    if (/^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(cleanTok) || /(?:^|\.)(?:bigmodel\.cn|z\.ai|zhipuai\.cn)$/i.test(normHost)) {
      addEntry(
        {
          source: 'session_extract',
          kind: 'zhipu_key',
          provider_group: 'zhipu',
          label: opts.subType || 'Zhipu API Key',
          domain: '',
          username: '',
          secret: cleanTok,
          note,
          context_snippet: ctx.slice(0, 500),
        },
        src,
      );
      return;
    }
    if (cleanTok.startsWith('gsk_') || /(?:^|\.)groq\.com$/i.test(normHost)) {
      addEntry(
        {
          source: 'session_extract',
          kind: 'groq_key',
          provider_group: 'groq',
          label: opts.subType || 'Groq API Key',
          domain: '',
          username: '',
          secret: cleanTok,
          note,
          context_snippet: ctx.slice(0, 500),
        },
        src,
      );
      return;
    }
    if (/(?:^|\.)deepseek\.com$/i.test(normHost)) {
      addEntry(
        {
          source: 'session_extract',
          kind: 'generic_sk',
          provider_group: 'deepseek',
          label: opts.subType || 'DeepSeek API Key',
          domain: '',
          username: '',
          secret: cleanTok,
          note,
          context_snippet: (ctx || 'base_url=https://api.deepseek.com/v1').slice(0, 500),
        },
        src,
      );
      return;
    }
    if (
      /(?:^|\.)(?:moonshot\.(?:cn|ai)|kimi\.com)$/i.test(normHost) ||
      /^sk-kimi-[A-Za-z0-9_-]{20,}$/.test(cleanTok)
    ) {
      const defaultEp =
        /(?:^|\.)kimi\.com$/i.test(normHost) || cleanTok.startsWith('sk-kimi-')
          ? 'https://api.kimi.com/coding/v1'
          : `https://${normHost}/v1`;
      addEntry(
        {
          source: 'session_extract',
          kind: cleanTok.startsWith('sk-kimi-') ? 'moonshot_key' : 'generic_sk',
          provider_group: 'moonshot',
          label: opts.subType || 'Moonshot / Kimi API Key',
          domain: '',
          username: '',
          secret: cleanTok,
          note,
          context_snippet: (ctx || `base_url=${defaultEp}`).slice(0, 500),
        },
        src,
      );
      return;
    }
    if (
      cleanTok.startsWith('xai-') ||
      /(?:^|\.)x\.ai$/i.test(normHost)
    ) {
      addEntry(
        {
          source: 'session_extract',
          kind: 'xai_key',
          provider_group: 'xai',
          label: opts.subType || 'xAI API Key',
          domain: '',
          username: '',
          secret: cleanTok,
          note,
          context_snippet: (ctx || 'base_url=https://api.x.ai/v1').slice(0, 500),
        },
        src,
      );
      return;
    }
    if (
      /^(?:nvapi-|pplx-|csk-|cpk_)/.test(cleanTok) ||
      /(?:^|\.)(?:mistral\.ai|minimax\.(?:io|chat|com)|minimaxi\.com|deepinfra\.com|integrate\.api\.nvidia\.com|volces\.com|chutes\.ai|siliconflow\.(?:cn|com)|together\.(?:xyz|ai)|fireworks\.ai|perplexity\.ai|cerebras\.ai|dashscope(?:-intl)?\.aliyuncs\.com)$/i.test(
        normHost,
      )
    ) {
      const secret = cleanUrl ? `relay|${cleanUrl}|${cleanTok}` : cleanTok;
      addEntry(
        {
          source: 'session_extract',
          kind: cleanUrl ? 'relay_api_key' : 'platform_token',
          provider_group: 'other_ai',
          label: opts.subType || '官方 AI API Key',
          domain: '',
          username: '',
          secret,
          note,
          context_snippet: ctx.slice(0, 500),
        },
        src,
      );
      return;
    }

    // Non-AI miscellaneous platform tokens (e.g. management.azure.com ARM tokens, site tokens) are intentionally dropped.
    void hostPrefix;
  };

  const addAwsEntry = (
    rawAk: string,
    rawSk: string | undefined,
    opts: { region?: string; sessionToken?: string; statusHint?: string; rawContext?: string },
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ) => {
    const ak = stripMarkdownCellFormatting(rawAk);
    if (!/^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(ak)) return;
    if (/placeholder|example/i.test(ak)) return;
    const sk = rawSk && isPlausibleAwsSecretKey(rawSk) ? stripMarkdownCellFormatting(rawSk) : '';
    const sessTok = opts.sessionToken?.trim() || '';
    // Standalone AKIA/ASIA without SecretAccessKey (or temporary ASIA STS key without SessionToken) cannot authenticate and must never enter the pool.
    if (!sk) return;
    if (ak.startsWith('ASIA') && !sessTok) return;
    const region = (opts.region || 'us-east-1').trim();
    const secret = ak.startsWith('ASIA') ? `${ak}|${sk}|${region}|${sessTok}` : `${ak}|${sk}|${region}`;
    const ctxParts = [
      `region=${region}`,
      sk ? 'has_secret=true' : 'has_secret=false',
      opts.statusHint ? `status=${stripMarkdownCellFormatting(opts.statusHint)}` : '',
      opts.rawContext
        ? opts.rawContext
            .split(ak)
            .join('<<TARGET_KEY>>')
            .split(sk || '__NONE__')
            .join('<SECRET>')
        : '',
    ].filter(Boolean);
    addEntry(
      {
        source: 'session_extract',
        kind: 'aws_ak',
        provider_group: 'other',
        label: 'AWS IAM AK',
        domain: '',
        username: '',
        secret,
        note,
        context_snippet: ctxParts.join(' | ').slice(0, 500),
      },
      src,
    );
  };

  const STRUCTURED_BUCKET_PROVIDER_MAP: Record<string, string> = {
    aws: 'aws',
    aws_bedrock: 'aws',
    bedrock: 'aws',
    azure: 'azure',
    azure_oai: 'azure_oai',
    azure_openai: 'azure_oai',
    azure_claude: 'azure_claude',
    azure_anthropic: 'azure_claude',
    vertex: 'vertex',
    service_account_json: 'vertex',
    openai: 'openai',
    oai: 'openai',
    anthropic: 'anthropic',
    ant: 'anthropic',
    gemini: 'gemini',
    google_ai_studio: 'gemini',
    gemini_google_ai_studio: 'gemini',
    openrouter: 'openrouter',
    or: 'openrouter',
    zhipu: 'zhipu',
    zhipu_zai: 'zhipu',
    moonshot: 'moonshot',
    kimi: 'moonshot',
    deepseek: 'deepseek',
    groq: 'groq',
    relay: 'relay',
    gateway: 'gateway',
    other: 'other',
    antigravity: 'antigravity',
    codex_oauth: 'codex_oauth',
    claude_oauth: 'claude_oauth',
    gemini_oauth: 'gemini_oauth',
    other_oauth: 'other_oauth',
  };

  const normalizeStructuredCredEntries = (parsed: unknown): unknown[] => {
    if (Array.isArray(parsed)) return parsed;
    if (!parsed || typeof parsed !== 'object') return [];
    const obj = parsed as Record<string, unknown>;
    const hasTopLevelPayload =
      Boolean(obj.provider) ||
      [
        'api_key',
        'key',
        'token',
        'secret',
        'access_key_id',
        'service_account_json',
        'private_key',
        'auth_json',
        'id_token_email',
      ].some((k) => k in obj) ||
      obj.type === 'service_account' ||
      obj.type === 'antigravity';
    if (hasTopLevelPayload) return [obj];

    const out: Record<string, unknown>[] = [];
    const pushBucketVal = (mappedProv: string, val: unknown) => {
      if (typeof val === 'string') {
        const s = val.trim();
        if (!s || s.length < 16 || /\s|[\u4e00-\u9fff]/.test(s)) return;
        out.push({ provider: mappedProv, api_key: s });
        return;
      }
      if (!val || typeof val !== 'object' || Array.isArray(val)) return;
      const rec = val as Record<string, unknown>;
      if (rec.found === false) return;
      if (rec.type === 'service_account' || Boolean(rec.private_key)) {
        out.push({ provider: 'vertex', service_account_json: rec });
        return;
      }
      const hasRecPayload = Boolean(
        rec.api_key ||
          rec.key ||
          rec.token ||
          rec.secret ||
          rec.access_key_id ||
          rec.endpoint ||
          rec.base_url ||
          rec.url ||
          rec.resource ||
          rec.service_account_json ||
          rec.auth_json ||
          rec.id_token_email ||
          rec.claudeAiOauth,
      );
      if (!hasRecPayload) return;
      out.push({
        ...rec,
        provider: String(rec.provider || mappedProv).trim() || mappedProv,
      });
    };

    for (const [rawBucket, bucketVal] of Object.entries(obj)) {
      const mappedProv = STRUCTURED_BUCKET_PROVIDER_MAP[rawBucket.trim().toLowerCase()];
      if (!mappedProv) continue;
      if (Array.isArray(bucketVal)) {
        for (const el of bucketVal) pushBucketVal(mappedProv, el);
      } else {
        pushBucketVal(mappedProv, bucketVal);
      }
    }
    return out;
  };

  const scanStructuredCredBlocks = (
    text: string,
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ): Array<[number, number]> => {
    const parsedSpans: Array<[number, number]> = [];
    const blockRe = /```artex-creds\s*\r?\n([\s\S]*?)```/gi;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(text)) !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(m[1].trim());
      } catch {
        continue;
      }
      parsedSpans.push([m.index, m.index + m[0].length]);
      const arr = normalizeStructuredCredEntries(parsed);
      for (const rawItem of arr) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const e = rawItem as Record<string, unknown>;
        if (e.found === false) continue;
        const provider = String(e.provider || '').trim().toLowerCase();
        const endpoint = String(e.endpoint || e.base_url || e.resource || e.url || '').trim();
        const apiKey = String(e.api_key || e.key || e.token || e.secret || e.access_key_id || '').trim();
        const secretKey = String(e.secret_key || e.aws_secret_access_key || e.secret_access_key || '').trim();
        const region = String(e.region || e.location || '').trim();
        const apiVersion = String(e.api_version || '').trim();
        const authHeader = String(e.auth_header || '').trim();
        const rawDeployments = e.deployments ?? e.models;
        const deployments = Array.isArray(rawDeployments)
          ? rawDeployments.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean).join(', ')
          : String(rawDeployments || '').trim();
        const statusHint = String(e.status || '').trim();
        const summaryHint = String(e.summary || '').trim();
        const hasSaPayload = Boolean(e.service_account_json || e.private_key || e.type === 'service_account');
        if (!apiKey && !hasSaPayload) continue;

        const azEndpoint =
          provider === 'azure_claude' &&
          /^https?:\/\/[^/]+\.(?:services\.ai|cognitiveservices)\.azure\.com\/?$/i.test(endpoint)
            ? `${endpoint.replace(/\/+$/, '')}/anthropic/v1/messages`
            : endpoint;

        if (
          provider === 'azure' ||
          provider === 'azure_oai' ||
          provider === 'azure_claude' ||
          (azEndpoint && normalizeAzureResourceUrl(azEndpoint))
        ) {
          addAzureEntry(
            azEndpoint,
            apiKey,
            {
              apiVersion,
              authHeader: authHeader || (provider === 'azure_claude' ? 'x-api-key' : ''),
              deployments,
              statusHint,
              summaryHint:
                provider === 'azure_claude' && !/claude|anthropic/i.test(summaryHint)
                  ? `${summaryHint} Azure Claude`.trim()
                  : summaryHint,
              structured: true,
            },
            src,
            note,
          );
          continue;
        }
        const entryType = String(e.type || '').trim().toLowerCase();
        if (
          provider === 'gateway' ||
          entryType === 'gateway' ||
          entryType === 'keyless_gateway' ||
          (endpoint && (!apiKey || /^(?:no-auth|none|unauth|anonymous|免密)$/i.test(apiKey)))
        ) {
          addOtherGatewayOrTokenEntry(
            'gateway',
            endpoint,
            'no-auth',
            { models: deployments, statusHint, summaryHint },
            src,
            note,
          );
          continue;
        }
        if (provider === 'other' || provider === 'relay' || provider === 'token' || entryType === 'relay' || entryType === 'token' || entryType === 'secret') {
          if (apiKey && !/^sk-/.test(apiKey) && !/^AIza/.test(apiKey) && !/^xai-/.test(apiKey)) {
            if (endpoint && (entryType === 'relay' || provider === 'relay' || /\/v1\b|litellm|gateway|api\./i.test(endpoint)) && isPlausibleCustomRelayKey(apiKey)) {
              addOtherGatewayOrTokenEntry(
                'relay',
                endpoint,
                apiKey,
                { subType: String(e.sub_provider || e.label || '自定义网关 Key'), models: deployments, statusHint, summaryHint },
                src,
                note,
              );
              continue;
            }
            addOtherGatewayOrTokenEntry(
              'token',
              endpoint || String(e.domain || ''),
              apiKey,
              { subType: String(e.sub_provider || e.label || '高权限令牌'), statusHint, summaryHint },
              src,
              note,
            );
            continue;
          }
        }
        if (provider === 'aws' || provider === 'bedrock' || /^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(apiKey) || /^ABSK/.test(apiKey)) {
          if (/^ABSK/.test(apiKey)) {
            if (!isPlausibleAbskBedrockKey(apiKey)) continue;
            const reg = region || 'us-east-1';
            addEntry(
              {
                source: 'session_extract',
                kind: 'aws_bedrock_key',
                provider_group: 'aws',
                label: 'AWS Bedrock Key',
                domain: '',
                username: '',
                secret: `${apiKey}|${reg}`,
                note,
                context_snippet: [`region=${reg}`, statusHint ? `status=${statusHint}` : '', summaryHint].filter(Boolean).join(' | '),
              },
              src,
            );
          } else {
            const sessionToken = String(e.session_token || e.aws_session_token || '').trim() || undefined;
            if (apiKey.includes('|')) {
              const [pAk = '', pSk = '', pReg = '', pTok = ''] = apiKey.split('|').map((s) => s.trim());
              addAwsEntry(
                pAk,
                pSk || secretKey || undefined,
                {
                  region: pReg || region || 'us-east-1',
                  sessionToken: pTok || sessionToken,
                  statusHint: [statusHint, summaryHint].filter(Boolean).join(' '),
                },
                src,
                note,
              );
            } else {
              addAwsEntry(
                apiKey,
                secretKey || undefined,
                {
                  region: region || 'us-east-1',
                  sessionToken,
                  statusHint: [statusHint, summaryHint].filter(Boolean).join(' '),
                },
                src,
                note,
              );
            }
          }
          continue;
        }
        if (provider === 'antigravity' || e.auth_json || e.id_token_email || e.type === 'antigravity') {
          const agyRaw =
            typeof e.auth_json === 'string'
              ? e.auth_json.trim()
              : e.auth_json && typeof e.auth_json === 'object'
                ? JSON.stringify(e.auth_json)
                : e.id_token_email || e.type === 'antigravity'
                  ? JSON.stringify(e)
                  : apiKey;
          for (const agy of extractAntigravityAuthJsons(agyRaw)) {
            addEntry(
              {
                source: 'session_extract',
                kind: 'antigravity_auth_json',
                provider_group: 'antigravity',
                label: 'Google Antigravity Plan',
                domain: '',
                username: agy.email,
                secret: agy.canonicalJson,
                note: note || 'format=json',
                context_snippet: [
                  `email=${agy.email}`,
                  agy.projectId ? `project=${agy.projectId}` : '',
                  statusHint,
                  summaryHint,
                ]
                  .filter(Boolean)
                  .join(' | '),
              },
              src,
            );
          }
          continue;
        }
        if (
          provider === 'codex_oauth' ||
          provider === 'claude_oauth' ||
          provider === 'gemini_oauth' ||
          provider === 'other_oauth' ||
          e.auth_mode === 'chatgpt' ||
          Boolean(e.claudeAiOauth)
        ) {
          const rawAcct =
            typeof e.auth_json === 'string'
              ? e.auth_json.trim()
              : e.auth_json && typeof e.auth_json === 'object'
                ? JSON.stringify(e.auth_json)
                : e.claudeAiOauth || e.auth_mode === 'chatgpt'
                  ? JSON.stringify(e)
                  : apiKey;
          for (const acct of extractAccountCandidatesFromText(rawAcct, src)) {
            addEntry(
              {
                source: 'session_extract',
                kind: acct.kind,
                provider_group: acct.provider,
                label: acct.label,
                domain: '',
                username: acct.username,
                secret: acct.secret,
                note: [note, acct.noteTag].filter(Boolean).join(' | '),
                context_snippet: [acct.contextSnippet, statusHint, summaryHint].filter(Boolean).join(' | '),
              },
              src,
            );
          }
          continue;
        }
        if (provider === 'vertex' || apiKey.startsWith('AQ.Ab8') || e.service_account_json || e.private_key || e.type === 'service_account') {
          const saRaw =
            typeof e.service_account_json === 'string'
              ? e.service_account_json.trim()
              : e.service_account_json && typeof e.service_account_json === 'object'
                ? JSON.stringify(e.service_account_json)
                : e.type === 'service_account' || e.private_key
                  ? JSON.stringify(e)
                  : apiKey;
          if (saRaw.startsWith('{') && saRaw.includes('service_account')) {
            for (const sa of extractGcpServiceAccountJsons(saRaw)) {
              addEntry(
                {
                  source: 'session_extract',
                  kind: 'vertex_sa_json',
                  provider_group: 'vertex',
                  label: 'Vertex AI SA',
                  domain: '',
                  username: '',
                  secret: sa.canonicalJson,
                  note,
                  context_snippet: `project=${sa.projectId} | client_email=${sa.clientEmail} | ${statusHint} ${summaryHint}`.trim(),
                },
                src,
              );
            }
          } else if (/^AQ\.Ab8[A-Za-z0-9_-]{30,120}$/.test(apiKey)) {
            addEntry(
              {
                source: 'session_extract',
                kind: 'vertex_api_key',
                provider_group: 'vertex',
                label: 'Vertex AI Key',
                domain: '',
                username: '',
                secret: apiKey,
                note,
                context_snippet: [
                  provider ? `provider=${provider}` : '',
                  endpoint ? `base_url=${endpoint}` : '',
                  deployments ? `models=${deployments}` : '',
                  region ? `region=${region}` : '',
                  statusHint,
                  summaryHint,
                ]
                  .filter(Boolean)
                  .join(' | '),
              },
              src,
            );
          }
          continue;
        }
        // Standard single keys emitted in artex-creds block
        const ctxStr = [
          endpoint ? `base_url=${endpoint}` : '',
          deployments ? `models=${deployments}` : '',
          statusHint ? `status=${statusHint}` : '',
          summaryHint,
        ]
          .filter(Boolean)
          .join(' | ');
        if (
          provider === 'zhipu' &&
          (/^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(apiKey) || /^sk-[A-Za-z0-9_-]{20,}$/.test(apiKey))
        ) {
          addEntry({ source: 'session_extract', kind: 'zhipu_key', provider_group: 'zhipu', label: 'Zhipu Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (provider === 'deepseek' && /^sk-[A-Za-z0-9_-]{20,}$/.test(apiKey)) {
          addEntry(
            {
              source: 'session_extract',
              kind: 'generic_sk',
              provider_group: 'deepseek',
              label: 'DeepSeek Key',
              domain: '',
              username: '',
              secret: apiKey,
              note,
              context_snippet: ctxStr || 'base_url=https://api.deepseek.com/v1',
            },
            src,
          );
        } else if (
          (provider === 'moonshot' && /^sk-[A-Za-z0-9_-]{20,}$/.test(apiKey)) ||
          /^sk-kimi-[A-Za-z0-9_-]{20,}$/.test(apiKey)
        ) {
          addEntry(
            {
              source: 'session_extract',
              kind: apiKey.startsWith('sk-kimi-') ? 'moonshot_key' : 'generic_sk',
              provider_group: 'moonshot',
              label: apiKey.startsWith('sk-kimi-') ? 'Kimi Code Key' : 'Moonshot Key',
              domain: '',
              username: '',
              secret: apiKey,
              note,
              context_snippet: ctxStr,
            },
            src,
          );
        } else if (
          provider === 'xai' ||
          provider === 'grok' ||
          /^xai-[A-Za-z0-9_-]{24,}$/.test(apiKey)
        ) {
          if (apiKey.length >= 20 && !/\s/.test(apiKey)) {
            addEntry(
              {
                source: 'session_extract',
                kind: 'xai_key',
                provider_group: 'xai',
                label: 'xAI Key',
                domain: '',
                username: '',
                secret: apiKey,
                note,
                context_snippet: ctxStr || 'base_url=https://api.x.ai/v1',
              },
              src,
            );
          }
        } else if (/^sk-ant-(?:api\d+-|oat\d+-|admin\d+-|usr-)[A-Za-z0-9_-]{16,}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'anthropic_key', provider_group: 'ant', label: 'Anthropic Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (/^sk-(?:proj-|svcacct-)[A-Za-z0-9_-]{16,}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'openai_key', provider_group: 'oai', label: 'OpenAI Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (/^sk-or-v1-[a-f0-9]{48,}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'openrouter_key', provider_group: 'or', label: 'OpenRouter Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (/^AIza[0-9A-Za-z_-]{35}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'gemini_key', provider_group: 'gemini', label: 'Gemini Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (/^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'zhipu_key', provider_group: 'zhipu', label: 'Zhipu Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        } else if (/^sk-[A-Za-z0-9]{24,}$/.test(apiKey)) {
          addEntry({ source: 'session_extract', kind: 'generic_sk', provider_group: 'sk', label: 'Generic API Key', domain: '', username: '', secret: apiKey, note, context_snippet: ctxStr }, src);
        }
      }
    }
    return parsedSpans;
  };

  const scanMarkdownCredentialTables = (
    text: string,
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ) => {
    if (!text.includes('|')) return;
    const lines = text.split(/\r?\n/);
    const splitRow = (line: string): string[] => {
      const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
      return trimmed.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
    };
    const isSepRow = (line: string): boolean =>
      /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(line.trim());

    for (let i = 0; i < lines.length - 2; i++) {
      if (!lines[i].includes('|') || !isSepRow(lines[i + 1])) continue;
      const headers = splitRow(lines[i]).map((h) => stripMarkdownCellFormatting(h).toLowerCase());
      if (headers.length < 2) continue;
      const colEndpoint = headers.findIndex((h) => /端点|endpoint|base.?url|resource|地址|url/.test(h));
      const colKey = headers.findIndex((h) => /api.?key|access.?key|凭据|密钥|key|token|\bak\b/.test(h) && !/secret.?key|secret.?access/.test(h));
      const colSecret = headers.findIndex((h) => /secret.?key|secret.?access|\bsk\b/.test(h));
      const colAuth = headers.findIndex((h) => /认证头|auth|header/.test(h));
      const colModels = headers.findIndex((h) => /部署|deployment|模型|model/.test(h));
      const colRegion = headers.findIndex((h) => /region|区域|location/.test(h));
      const colSessionToken = headers.findIndex((h) => /session.?token|sts.?token/.test(h));
      const colStatus = headers.findIndex((h) => /实测|状态|status|分级|验活|结果/.test(h));
      const colApiVer = headers.findIndex((h) => /api.?version|版本/.test(h));
      if (colKey < 0 && colEndpoint < 0) continue;

      let r = i + 2;
      while (r < lines.length && lines[r].trim().includes('|') && !isSepRow(lines[r])) {
        const cells = splitRow(lines[r]);
        const endpointCell = colEndpoint >= 0 ? stripMarkdownCellFormatting(cells[colEndpoint] || '') : '';
        const keyCell = colKey >= 0 ? stripMarkdownCellFormatting(cells[colKey] || '') : '';
        const secretCell = colSecret >= 0 ? stripMarkdownCellFormatting(cells[colSecret] || '') : '';
        const authCell = colAuth >= 0 ? stripMarkdownCellFormatting(cells[colAuth] || '') : '';
        const modelsCell = colModels >= 0 ? stripMarkdownCellFormatting(cells[colModels] || '') : '';
        const regionCell = colRegion >= 0 ? stripMarkdownCellFormatting(cells[colRegion] || '') : '';
        const sessTokCell = colSessionToken >= 0 ? stripMarkdownCellFormatting(cells[colSessionToken] || '') : '';
        const statusCell = colStatus >= 0 ? stripMarkdownCellFormatting(cells[colStatus] || '') : '';
        const apiVerCell = colApiVer >= 0 ? stripMarkdownCellFormatting(cells[colApiVer] || '') : '';

        // 1. Azure OpenAI / Foundry / APIM table row
        if (endpointCell && keyCell && normalizeAzureResourceUrl(endpointCell) && isPlausibleAzureApiKey(keyCell)) {
          const rowVer = apiVerCell || /(202\d-\d{2}-\d{2}(?:-preview)?)/.exec(lines[r])?.[1] || '';
          addAzureEntry(
            endpointCell,
            keyCell,
            {
              apiVersion: rowVer,
              authHeader: authCell,
              deployments: modelsCell,
              statusHint: statusCell,
              rawContext: lines[r].trim().slice(0, 320),
              structured: true,
            },
            src,
            note,
          );
        }
        // 2. AWS Bedrock table row (AK + SK or ABSK)
        if (/^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(keyCell)) {
          const reg = regionCell || AWS_REGION_RE.exec(lines[r])?.[1] || 'us-east-1';
          addAwsEntry(
            keyCell,
            secretCell || undefined,
            {
              region: reg,
              sessionToken: sessTokCell || undefined,
              statusHint: statusCell,
              rawContext: lines[r].trim().slice(0, 320),
            },
            src,
            note,
          );
        } else if (isPlausibleAbskBedrockKey(keyCell)) {
          const reg = regionCell || AWS_REGION_RE.exec(lines[r])?.[1] || 'us-east-1';
          addEntry(
            {
              source: 'session_extract',
              kind: 'aws_bedrock_key',
              provider_group: 'aws',
              label: 'AWS Bedrock Key',
              domain: '',
              username: '',
              secret: `${keyCell}|${reg}`,
              note,
              context_snippet: [`region=${reg}`, modelsCell ? `models=${modelsCell}` : '', statusCell ? `status=${statusCell}` : '']
                .filter(Boolean)
                .join(' | '),
            },
            src,
          );
        }
        // 3. Custom-prefix OpenAI-compatible relay gateway row (non-sk key + non-Azure /v1 endpoint)
        if (
          endpointCell &&
          keyCell &&
          !normalizeAzureResourceUrl(endpointCell) &&
          isPlausibleCustomRelayKey(keyCell) &&
          /\/v1\b|litellm|gateway|llm|openai|bearer|200|额度|可用/i.test(lines[r])
        ) {
          addOtherGatewayOrTokenEntry(
            'relay',
            endpointCell,
            keyCell,
            { models: modelsCell, statusHint: statusCell },
            src,
            note,
          );
        }
        r++;
      }
      i = r - 1;
    }
  };

  const scanTextForSecrets = (
    rawText: string,
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
    note: string,
  ) => {
    if (!rawText.trim()) return;
    const text = unwrapBacktickSoftWrappedTokens(rawText);

    // Stage A: Structured ```artex-creds JSON blocks (zero false positives)
    const parsedStructuredSpans = text.includes('artex-creds')
      ? scanStructuredCredBlocks(text, src, note)
      : [];

    // Stage B: Markdown credential tables (handles Azure / AWS / multi-field tables directly)
    if (text.includes('|')) {
      scanMarkdownCredentialTables(text, src, note);
    }

    // Stage C1: Context-paired Azure OpenAI / AI Foundry / APIM extraction (non-table blocks, bounded to avoid cross-row bleed)
    if (/azure\.com|azure-api\.net/i.test(text)) {
      const azureUrlRe =
        /https?:\/\/[a-z0-9][a-z0-9.-]*\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com|azure-api\.net)(?:\/[^\s"'`<>|)\\]*)?/gi;
      const urlMatches: Array<{ rawUrl: string; index: number }> = [];
      let um: RegExpExecArray | null;
      while ((um = azureUrlRe.exec(text)) !== null) {
        urlMatches.push({ rawUrl: um[0], index: um.index });
      }
      for (let ui = 0; ui < urlMatches.length; ui++) {
        const { rawUrl, index } = urlMatches[ui];
        if (parsedStructuredSpans.some(([s, e]) => index >= s && index < e)) continue;
        const norm = normalizeAzureResourceUrl(rawUrl);
        if (!norm) continue;
        // Skip Markdown table rows here — Stage B parses tables cleanly row-by-row without cross-row bleed
        const lineStart = text.lastIndexOf('\n', index) + 1;
        const lineEndRaw = text.indexOf('\n', index + rawUrl.length);
        const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
        const curLine = text.slice(lineStart, lineEnd);
        if ((curLine.match(/\|/g) || []).length >= 2) continue;

        const prevUrlEnd = ui > 0 ? urlMatches[ui - 1].index + urlMatches[ui - 1].rawUrl.length : 0;
        const nextUrlStart = ui + 1 < urlMatches.length ? urlMatches[ui + 1].index : text.length;
        let winStart = Math.max(prevUrlEnd, index - 220);
        let winEnd = Math.min(nextUrlStart, index + rawUrl.length + 360);
        const fenceBefore = text.lastIndexOf('```', index);
        if (fenceBefore >= winStart) {
          const nl = text.indexOf('\n', fenceBefore);
          winStart = nl !== -1 && nl < index ? nl + 1 : Math.min(index, fenceBefore + 3);
        }
        const fenceAfter = text.indexOf('```', index + rawUrl.length);
        if (fenceAfter !== -1 && fenceAfter < winEnd) {
          winEnd = fenceAfter;
        }
        let win = text.slice(winStart, Math.max(winStart, winEnd));
        const resSubdomain = (() => {
          try {
            return new URL(norm.resource).hostname.split('.')[0]?.toLowerCase() || '';
          } catch {
            return '';
          }
        })();
        const urlEndInWin = Math.max(0, index + rawUrl.length - winStart);
        const unrelatedResAfter = /\bANTHROPIC_FOUNDRY_RESOURCE\s*(?:\\?["'`*]{1,2})?\s*[:=：]\s*(?:\\?["'`*]{1,2})?([a-z0-9][a-z0-9-]*)/i.exec(
          win.slice(urlEndInWin),
        );
        if (unrelatedResAfter?.[1] && unrelatedResAfter[1].toLowerCase() !== resSubdomain) {
          win = win.slice(0, urlEndInWin + unrelatedResAfter.index);
        }
        const apiVer =
          norm.apiVersion ||
          /(?:api[_-]?version|apiVersion)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?(202\d-\d{2}-\d{2}(?:-preview)?)/i.exec(
            win,
          )?.[1] ||
          DEFAULT_AZURE_API_VERSION;
        const authHint = /authorization\s*:\s*bearer/i.test(win)
          ? 'Authorization: Bearer'
          : /x-api-key/i.test(win)
            ? 'x-api-key'
            : /api-key/i.test(win)
              ? 'api-key'
              : '';
        const depHint =
          norm.deployment ||
          /(?:deployments?(?:_name)?|models?|部署)\s*(?:\\?["'`*]{1,2})?\s*[:=：]\s*(?:\[\s*)?(?:\\?["'`*]{1,2})?([A-Za-z0-9._-]{3,40})/i.exec(
            win,
          )?.[1] ||
          '';

        const keyCandidates = new Set<string>();
        const kvKeyRe =
          /(?:^|[^A-Za-z0-9_])(?:(?:azure|anthropic|foundry|claude)(?:[_-]?(?:openai|claude|anthropic|foundry|ai|cog(?:nitive)?|project)){0,2}[_-]?(?:api[_-]?key|key|secret|token)(?:[_-]?\d+)?|azureOpenAiKey|x-api-key|api[_-]?key|apiKey|ocp-apim-subscription-key|subscription[_-]?key|subscriptionKey|secret|token|key|value)\s*(?:\\?["'`*]{1,2})?\s*[:=：]\s*(?:\\?["'`*]{1,2})?([A-Fa-f0-9]{32}|[A-Za-z0-9_-]{64,96})(?=$|[\s\\"'`,;)\]}，。；）】])/gi;
        let km: RegExpExecArray | null;
        while ((km = kvKeyRe.exec(win)) !== null) {
          if (isPlausibleAzureApiKey(km[1])) keyCandidates.add(km[1]);
        }
        // Azure AI Foundry signature keys (84-char alphanumeric containing JQQJ99)
        const foundryKeyRe = /\b([A-Za-z0-9]{20,}JQQJ99[A-Za-z0-9]{10,})\b/g;
        while ((km = foundryKeyRe.exec(win)) !== null) {
          if (isPlausibleAzureApiKey(km[1])) keyCandidates.add(km[1]);
        }
        const explicitClaudeOnlyHint =
          /\b(?:AZURE_CLAUDE_API_KEY|ANTHROPIC_FOUNDRY_API_KEY|AZURE_ANTHROPIC_API_KEY|CLAUDE_CODE_USE_FOUNDRY)\b/i.test(win) &&
          !/\bAZURE_OPENAI_API_KEY\b/i.test(win);
        const targetResource =
          explicitClaudeOnlyHint && /^https?:\/\/[^/]+\.services\.ai\.azure\.com\/?$/i.test(norm.resource)
            ? `${norm.resource.replace(/\/+$/, '')}/anthropic/v1/messages`
            : norm.resource;
        for (const k of keyCandidates) {
          addAzureEntry(
            targetResource,
            k,
            {
              apiVersion: explicitClaudeOnlyHint ? 'v1' : apiVer,
              authHeader: explicitClaudeOnlyHint ? authHint || 'x-api-key' : authHint,
              deployments: depHint,
              summaryHint: explicitClaudeOnlyHint ? 'Azure Claude' : '',
              rawContext: win.replace(/\s+/g, ' ').slice(0, 320),
            },
            src,
            note,
          );
        }
      }
    }

    // Stage C1b: ANTHROPIC_FOUNDRY_RESOURCE + key pairing (without explicit https://... URL)
    if (/ANTHROPIC_FOUNDRY_RESOURCE/i.test(text)) {
      const foundryResRe =
        /\bANTHROPIC_FOUNDRY_RESOURCE\s*(?:\\?["'`*]{1,2})?\s*[:=：]\s*(?:\\?["'`*]{1,2})?([a-z0-9][a-z0-9-]{1,62})(?=$|[\s\\"'`,;)\]}，。；）】])/gi;
      const resMatches: Array<{ resName: string; index: number; end: number }> = [];
      let frm: RegExpExecArray | null;
      while ((frm = foundryResRe.exec(text)) !== null) {
        resMatches.push({ resName: frm[1].trim().toLowerCase(), index: frm.index, end: frm.index + frm[0].length });
      }
      const foundryKvKeyRe =
        /(?:^|[^A-Za-z0-9_])(?:(?:azure|anthropic|foundry|claude)(?:[_-]?(?:openai|claude|anthropic|foundry|ai|cog(?:nitive)?|project)){0,2}[_-]?(?:api[_-]?key|key|secret|token)(?:[_-]?\d+)?|x-api-key|api[_-]?key|apiKey|secret|token|key)\s*(?:\\?["'`*]{1,2})?\s*[:=：]\s*(?:\\?["'`*]{1,2})?([A-Fa-f0-9]{32}|[A-Za-z0-9_-]{64,96})(?=$|[\s\\"'`,;)\]}，。；）】])/gi;
      const foundrySigKeyRe = /\b([A-Za-z0-9]{20,}JQQJ99[A-Za-z0-9]{10,})\b/g;
      for (let ri = 0; ri < resMatches.length; ri++) {
        const { resName, index, end } = resMatches[ri];
        if (
          /^(?:my-resource|your-resource|example|placeholder|dummy|mock|test|foundry-resource|resource-name)$/i.test(
            resName,
          )
        ) {
          continue;
        }
        const prevEnd = ri > 0 ? resMatches[ri - 1].end : 0;
        const nextStart = ri + 1 < resMatches.length ? resMatches[ri + 1].index : text.length;
        let winStart = Math.max(prevEnd, index - 320);
        let winEnd = Math.min(nextStart, end + 420);
        const fenceBefore = text.lastIndexOf('```', index);
        if (fenceBefore >= winStart) {
          const nl = text.indexOf('\n', fenceBefore);
          winStart = nl !== -1 && nl < index ? nl + 1 : Math.min(index, fenceBefore + 3);
        }
        const fenceAfter = text.indexOf('```', end);
        if (fenceAfter !== -1 && fenceAfter < winEnd) {
          winEnd = fenceAfter;
        }
        const win = text.slice(winStart, Math.max(winStart, winEnd));
        const keyCandidates = new Set<string>();
        let km: RegExpExecArray | null;
        foundryKvKeyRe.lastIndex = 0;
        while ((km = foundryKvKeyRe.exec(win)) !== null) {
          if (isPlausibleAzureApiKey(km[1])) keyCandidates.add(km[1]);
        }
        foundrySigKeyRe.lastIndex = 0;
        while ((km = foundrySigKeyRe.exec(win)) !== null) {
          if (isPlausibleAzureApiKey(km[1])) keyCandidates.add(km[1]);
        }
        for (const k of keyCandidates) {
          addAzureEntry(
            `https://${resName}.services.ai.azure.com/anthropic/v1/messages`,
            k,
            {
              apiVersion: 'v1',
              authHeader: 'x-api-key',
              summaryHint: 'Azure Claude Foundry Resource',
              rawContext: win.replace(/\s+/g, ' ').slice(0, 320),
            },
            src,
            note,
          );
        }
      }
    }

    // Stage C2: Context-paired AWS AKIA/ASIA + SecretAccessKey + Region (including pipe-composite AK|SK[|region][|sessionToken])
    if (/AKIA|ASIA/.test(text)) {
      const compositeAwsRe =
        /\b((?:AKIA|ASIA)[0-9A-Z]{16})\|([A-Za-z0-9/+=]{40})(?:\|([a-z]{2}-[a-z]+-\d))?(?:\|([A-Za-z0-9/+=]{40,}))?(?=[\s'"`),;|]|$)/g;
      const handledAkOffsets = new Set<number>();
      let cm: RegExpExecArray | null;
      while ((cm = compositeAwsRe.exec(text)) !== null) {
        const [, cAk, cSk, cReg, cTok] = cm;
        if (isPlausibleAwsSecretKey(cSk)) {
          handledAkOffsets.add(cm.index);
          addAwsEntry(
            cAk,
            cSk,
            {
              region: cReg || 'us-east-1',
              sessionToken: cTok || undefined,
              rawContext: cm[0].slice(0, 200),
            },
            src,
            note,
          );
        }
      }

      const awsAkRe = /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
      const akMatches: Array<{ ak: string; index: number }> = [];
      const claimedSkOffsets = new Set<number>();
      let am: RegExpExecArray | null;
      while ((am = awsAkRe.exec(text)) !== null) {
        akMatches.push({ ak: am[1], index: am.index });
      }
      for (let ai = 0; ai < akMatches.length; ai++) {
        const { ak, index } = akMatches[ai];
        if (handledAkOffsets.has(index)) continue;
        // Skip public AWS S3 presigned URL query params (X-Amz-Credential=AKIA.../YYYYMMDD/region/s3/aws4_request) — never contains SecretAccessKey
        const beforeAk = text.slice(Math.max(0, index - 48), index);
        const afterAk = text.slice(index + ak.length, Math.min(text.length, index + ak.length + 56));
        if (
          /X-Amz-Credential(?:=|%3D)$/i.test(beforeAk) ||
          /^(?:%2F|\/)\d{8}(?:%2F|\/)[a-z0-9-]+(?:%2F|\/)s3(?:%2F|\/)aws4_request/i.test(afterAk)
        ) {
          continue;
        }
        const lineStart = text.lastIndexOf('\n', index) + 1;
        const lineEndRaw = text.indexOf('\n', index + ak.length);
        const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
        const curLine = text.slice(lineStart, lineEnd);
        const isTableLine = (curLine.match(/\|/g) || []).length >= 2;
        const prevAkEnd = ai > 0 ? akMatches[ai - 1].index + akMatches[ai - 1].ak.length : 0;
        const nextAkStart = ai + 1 < akMatches.length ? akMatches[ai + 1].index : text.length;
        const winStart = isTableLine ? lineStart : Math.max(prevAkEnd, index - 200);
        const winEnd = isTableLine ? lineEnd : Math.min(nextAkStart, index + ak.length + (ak.startsWith('ASIA') ? 2200 : 480));
        const win = text.slice(winStart, winEnd);
        const labeledSkRe =
          /(?:aws_secret_access_key|secret_?access_?key|secretAccessKey|secret_?key|secretKey|aws_secret|secret)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?([A-Za-z0-9/+=]{40})(?=$|[\s\\"'`,;)\]}])/gi;
        let sk: string | undefined;
        let lm: RegExpExecArray | null;
        while ((lm = labeledSkRe.exec(win)) !== null) {
          const valPos = winStart + lm.index + lm[0].indexOf(lm[1]);
          if (!claimedSkOffsets.has(valPos) && isPlausibleAwsSecretKey(lm[1])) {
            sk = lm[1];
            claimedSkOffsets.add(valPos);
            break;
          }
        }
        if (!sk) {
          const postStart = index + ak.length;
          const postAk = text.slice(postStart, Math.min(nextAkStart, postStart + 180));
          const barePairMatch = /^[\s,;|:/`"'=-]{1,24}([A-Za-z0-9/+=]{40})(?=$|[\s,;|`"'()])/.exec(postAk);
          if (barePairMatch?.[1] && isPlausibleAwsSecretKey(barePairMatch[1])) {
            const valPos = postStart + barePairMatch[0].indexOf(barePairMatch[1]);
            if (!claimedSkOffsets.has(valPos)) {
              sk = barePairMatch[1];
              claimedSkOffsets.add(valPos);
            }
          }
        }
        const reg = AWS_REGION_RE.exec(win)?.[1] || 'us-east-1';
        let sessToken: string | undefined;
        if (ak.startsWith('ASIA')) {
          const sessRe =
            /(?:aws_session_token|session_?token|sessionToken|security_?token|\bToken)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?([A-Za-z0-9/+=]{80,})(?=$|[\s\\"'`,;)\]}])/gi;
          let sm: RegExpExecArray | null;
          while ((sm = sessRe.exec(win)) !== null) {
            const candTok = sm[1];
            if (!candTok.startsWith('eyJ')) {
              sessToken = candTok;
              break;
            }
          }
        }
        if (sk) {
          addAwsEntry(
            ak,
            sk,
            { region: reg, sessionToken: sessToken, rawContext: win.replace(/\s+/g, ' ').slice(0, 320) },
            src,
            note,
          );
        }
      }
    }

    // Stage C3: GCP / Vertex AI Service Account JSON extraction
    if (text.includes('service_account') && text.includes('private_key')) {
      for (const sa of extractGcpServiceAccountJsons(text)) {
        addEntry(
          {
            source: 'session_extract',
            kind: 'vertex_sa_json',
            provider_group: 'vertex',
            label: 'Vertex AI SA',
            domain: '',
            username: '',
            secret: sa.canonicalJson,
            note,
            context_snippet: `project=${sa.projectId} | client_email=${sa.clientEmail}`,
          },
          src,
        );
      }
    }

    // Stage C3b: Account Pool OAuth extraction (Antigravity, Codex/ChatGPT, Claude OAuth, Gemini CLI, OpenCode/Kimi)
    for (const acct of extractAccountCandidatesFromText(text, src)) {
      addEntry(
        {
          source: 'session_extract',
          kind: acct.kind,
          provider_group: acct.provider,
          label: acct.label,
          domain: '',
          username: acct.username,
          secret: acct.secret,
          note: [note, acct.noteTag].filter(Boolean).join(' | '),
          context_snippet: acct.contextSnippet,
        },
        src,
      );
    }

    // Stage C4: Standard single-prefix regex patterns
    for (const pat of SECRET_PATTERNS) {
      pat.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pat.regex.exec(text)) !== null) {
        const val = match[0];
        if (/^(sk-[x*]+|.*placeholder.*|.*example.*)$/i.test(val)) continue;
        // Skip generic_sk if already covered by more specific sk-ant-/sk-proj-/sk-svcacct-/sk-kimi- prefix
        if (pat.kind === 'generic_sk') {
          if (
            val.startsWith('sk-ant-') ||
            val.startsWith('sk-proj-') ||
            val.startsWith('sk-svcacct-') ||
            val.startsWith('sk-admin-') ||
            val.startsWith('sk-or-v1-') ||
            val.startsWith('sk-kimi-')
          ) {
            continue;
          }
          // Require alphanumeric mix (digits + letters) so hyphenated English identifiers/slugs never false-positive
          const bodyPart = val.slice(3);
          if (!/[0-9]/.test(bodyPart) || !/[A-Za-z]/.test(bodyPart)) {
            continue;
          }
        }
        // aws_ak already handled in Stage C2 (with secret pairing); avoid duplicating standalone AKIA
        if (pat.kind === 'aws_ak') {
          continue;
        }
        // Skip sk-ant-oat / sk-ant-ort from Anthropic API key pool (handled in Claude OAuth Account Pool)
        if (pat.kind === 'anthropic_key' && /^sk-ant-(?:oat|ort)\d+-/i.test(val)) {
          continue;
        }
        // Reject truncated AQ.Ab8... / sk-ant-... preview tokens immediately followed by ellipsis or masking asterisks
        if (pat.kind === 'vertex_api_key' || pat.kind === 'anthropic_key') {
          const tailAfter = text.slice(match.index + val.length, match.index + val.length + 6);
          if (/^(?:\.{2,}|…|-…|\*{2,})/.test(tailAfter)) {
            continue;
          }
        }
        // Reject fake WASM/binary ABSK strings whose base64 body does not start with BedrockAPIKey-
        if (pat.kind === 'aws_bedrock_key' && !isPlausibleAbskBedrockKey(val)) {
          continue;
        }
        // Append region for ABSK Bedrock Bearer keys if present nearby
        let finalSecret = val;
        if (pat.kind === 'aws_bedrock_key') {
          const win = text.slice(Math.max(0, match.index - 160), Math.min(text.length, match.index + val.length + 160));
          const reg = AWS_REGION_RE.exec(win)?.[1] || 'us-east-1';
          finalSecret = `${val}|${reg}`;
        }
        const snippet = buildContextSnippetAroundMatch(text, match.index, val);
        addEntry(
          {
            source: 'session_extract',
            kind: pat.kind,
            provider_group: pat.provider_group,
            label: pat.label,
            domain: '',
            username: '',
            secret: finalSecret,
            note,
            context_snippet: snippet,
          },
          src,
        );
      }
    }

    // Stage C5: Context-gated Zhipu / BigModel key (<32-hex>.<12-32 alnum>)
    const zhipuRe = /(?<![A-Za-z0-9_.])([a-f0-9]{32}\.[A-Za-z0-9]{12,32})(?![A-Za-z0-9_.])/g;
    let zMatch: RegExpExecArray | null;
    while ((zMatch = zhipuRe.exec(text)) !== null) {
      const val = zMatch[1];
      const win = text.slice(Math.max(0, zMatch.index - 220), Math.min(text.length, zMatch.index + val.length + 220));
      if (!/zhipu|bigmodel|glm-|zhipuai|api\.z\.ai|智谱/i.test(win)) continue;
      if (/placeholder|example|mock|fake/i.test(val)) continue;
      const snippet = buildContextSnippetAroundMatch(text, zMatch.index, val);
      addEntry(
        {
          source: 'session_extract',
          kind: 'zhipu_key',
          provider_group: 'zhipu',
          label: 'Zhipu Key',
          domain: '',
          username: '',
          secret: val,
          note,
          context_snippet: snippet,
        },
        src,
      );
    }
  };

  const mapStructuredCredProvider = (rawProvider: string, rawService: string, endpointVal: string, secretVal: string): string => {
    const combined = `${rawProvider} ${rawService}`.toLowerCase();
    if (/azure[-_\s]*(?:claude|anthropic)/i.test(combined) || (/services\.ai\.azure\.com\/anthropic/i.test(endpointVal))) {
      return 'azure_claude';
    }
    if (/azure/i.test(combined) || (endpointVal && normalizeAzureResourceUrl(endpointVal))) {
      return 'azure';
    }
    if (/aws|bedrock/i.test(combined)) return 'aws';
    if (/vertex/i.test(combined) || (/gcp/i.test(combined) && (secretVal.trim().startsWith('{') || secretVal.startsWith('AQ.Ab8')))) {
      return 'vertex';
    }
    if (/anthropic|claude/i.test(combined)) return 'anthropic';
    if (/openai/i.test(combined)) return 'openai';
    if (/gemini|google[-_\s]*ai[-_\s]*studio/i.test(combined)) return 'gemini';
    if (/openrouter/i.test(combined)) return 'openrouter';
    if (/zhipu|bigmodel/i.test(combined)) return 'zhipu';
    if (
      /moonshot|kimi/i.test(combined) ||
      /^sk-kimi-/.test(secretVal) ||
      /(?:^|\.)(?:moonshot\.(?:cn|ai)|kimi\.com)/i.test(endpointVal)
    ) {
      return 'moonshot';
    }
    if (
      /\b(?:xai|grok)\b|x\.ai/i.test(combined) ||
      /^xai-/.test(secretVal) ||
      /(?:^|\.)x\.ai(?:\/|:|$)/i.test(endpointVal)
    ) {
      return 'xai';
    }
    return '';
  };

  // 1. Remote structured Task Credentials from ARTEX /api/tasks/{id}/credentials
  for (const s of sessions) {
    for (const rawCred of s.credentials || []) {
      const domain = String(rawCred.domain || '').trim();
      const endpoint = String(rawCred.endpoint || '').trim();
      const service = String(rawCred.service || '').trim();
      const provider = String(rawCred.provider || '').trim();
      const statusField = String(rawCred.status || '').trim();
      const username = String(rawCred.username || '').trim();
      const secretVal = String(rawCred.secret || rawCred.password || '').trim();
      if (!domain && !endpoint && !username && !secretVal) continue;

      const rawNote = String(rawCred.note || '');
      const rawNoteOnly = String(rawCred.raw_note || '').trim();
      const credSrc = {
        node_id: s.node_id,
        node_name: s.node_name,
        task_id: s.task_id,
        task_name: s.task_name,
      };
      const extractNote = '从任务结构化凭据自动提取';

      const mappedProvider = mapStructuredCredProvider(provider, service, endpoint || domain, secretVal);
      const effectiveEndpoint = endpoint || (/^https?:\/\//i.test(domain) ? domain : '');
      const syntheticParts: string[] = [];
      if (mappedProvider && (secretVal !== '' || Boolean(rawCred.service_account_json))) {
        const credObj: Record<string, unknown> = {
          provider: mappedProvider,
          ...(effectiveEndpoint ? { endpoint: effectiveEndpoint } : {}),
          ...(statusField ? { status: statusField } : {}),
          summary: rawNoteOnly || rawNote || service || mappedProvider,
        };
        if (/^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(username) && secretVal) {
          credObj.api_key = username;
          credObj.secret_key = secretVal;
        } else if (secretVal) {
          credObj.api_key = secretVal;
        }
        if (mappedProvider === 'vertex' && (rawCred.service_account_json || secretVal.trim().startsWith('{'))) {
          credObj.service_account_json = rawCred.service_account_json || secretVal;
        }
        const regionMatch = AWS_REGION_RE.exec(`${rawNote} ${effectiveEndpoint}`);
        if (regionMatch?.[1]) {
          credObj.region = regionMatch[1];
        }
        const verMatch = /(202\d-\d{2}-\d{2}(?:-preview)?)/.exec(`${rawNote} ${effectiveEndpoint}`);
        if (verMatch?.[1]) {
          credObj.api_version = verMatch[1];
        }
        syntheticParts.push('```artex-creds\n' + JSON.stringify([credObj]) + '\n```');
      }

      const plainLines = [
        service ? `service=${service}` : '',
        provider ? `provider=${provider}` : '',
        effectiveEndpoint ? `endpoint=${effectiveEndpoint}` : '',
        domain && domain !== effectiveEndpoint ? `domain=${domain}` : '',
        username ? `username=${username}` : '',
        secretVal ? `secret=${secretVal}` : '',
        statusField ? `status=${statusField}` : '',
        rawNote ? `note=${rawNote}` : '',
      ].filter(Boolean);
      if (plainLines.length > 0) {
        syntheticParts.push(plainLines.join('\n'));
      }

      const beforeHits = sessionExtractHits;
      if (syntheticParts.length > 0) {
        scanTextForSecrets(syntheticParts.join('\n'), credSrc, extractNote);
      }

      if (sessionExtractHits === beforeHits) {
        const taskCtx = [domain ? `domain=${domain}` : '', username ? `user=${username}` : '', rawNote]
          .filter(Boolean)
          .join(' · ')
          .slice(0, 480);
        addEntry(
          {
            source: 'task_credentials',
            kind: 'account',
            provider_group: 'other',
            label: `${String(rawCred.source || 'agent')} 账号`,
            domain,
            username,
            secret: secretVal,
            note: rawNote,
            context_snippet: taskCtx,
          },
          credSrc,
        );
      }
    }
  }

  // 2. Regex-extracted API Keys / Tokens from captured transcripts (main + planner + worker intents)
  for (const a of activities) {
    const text = `${a.summary}\n${a.detail}`;
    const sMeta = sessions.find((s) => s.node_id === a.node_id && s.task_id === a.task_id);
    scanTextForSecrets(
      text,
      { node_id: a.node_id, node_name: a.node_name, task_id: a.task_id, task_name: sMeta?.task_name, seq: a.seq },
      `从 ${a.worker || 'agent'} 会话 #${a.seq} 自动提取`,
    );
  }

  // 2b. Safety-net extraction from synced confirmed findings (summary / evidence / report)
  for (const f of findings) {
    const fNodeId = String(f._node_id || f.node_id || '').trim();
    const fNodeName = String(f._node_name || f.node_name || fNodeId).trim();
    const fTaskId = String(f.task_id ?? '').trim();
    const fId = String(f.id ?? '').trim();
    const text = [
      f.name,
      f.title,
      f.summary,
      f.description,
      f.evidence,
      f.report,
      f.detail,
      f.reproduction,
      f.proof,
    ]
      .filter((v) => typeof v === 'string' && v.trim() !== '')
      .join('\n');
    if (!text) continue;
    const sMeta = sessions.find((s) => s.node_id === fNodeId && s.task_id === fTaskId);
    const fSrc = {
      node_id: fNodeId || sMeta?.node_id || '',
      node_name: fNodeName || sMeta?.node_name || fNodeId,
      task_id: fTaskId,
      task_name: sMeta?.task_name,
    };
    const fNote = `从已确认发现 #${fId || '?'} 详情自动提取`;
    scanTextForSecrets(text, fSrc, fNote);

    // Detect keyless / unauthenticated LLM proxy gateways recorded in high/critical findings (e.g. OmniRoute)
    const sev = String(f.severity || '').toLowerCase();
    if (
      (sev === 'critical' || sev === 'high') &&
      /(?:omniroute|litellm|one-api|new-api|llm\s*网关|代理网关|openai\s*兼容)/i.test(text) &&
      /(?:未授权调用|匿名代理|免密|无需\s*key|无\s*key|unauthenticated)/i.test(text)
    ) {
      const gwUrls = text.match(/https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/(?:v1|api\/v1|openai\/v1))?/gi) || [];
      for (const rawGw of gwUrls.slice(0, 2)) {
        if (isCanaryOrOastUrl(rawGw)) continue;
        if (/openai\.com|anthropic\.com|googleapis\.com|azure\.com|azure-api\.net|github\.com|example\.com/i.test(rawGw)) continue;
        addOtherGatewayOrTokenEntry(
          'gateway',
          rawGw,
          'no-auth',
          { summaryHint: String(f.name || f.title || '免密 LLM 代理网关').slice(0, 80) },
          fSrc,
          fNote,
        );
      }
    }

    // Detect custom-prefix OpenAI-compatible gateway API keys (e.g. {"api_key":"ERONX..."} + /v1/models or /v1/chat/completions)
    if (
      (sev === 'critical' || sev === 'high') &&
      /(?:\/v1\/models|\/v1\/chat\/completions|litellm|openai\s*兼容)/i.test(text) &&
      /api[_-]?key/i.test(text)
    ) {
      const urlCandidates = (
        text.match(/https?:\/\/[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[A-Za-z0-9._~/-]*)?/gi) || []
      ).filter(
        (u) =>
          !isCanaryOrOastUrl(u) &&
          !/openai\.com|anthropic\.com|googleapis\.com|azure\.com|azure-api\.net|github\.com|example\.com|example\.org/i.test(u),
      );
      const preferredUrl =
        urlCandidates.find((u) => /\/v1(?:\/(?:signup|models|chat\/completions|keys))?/i.test(u)) ||
        urlCandidates.find((u) => /^https?:\/\/api\./i.test(u)) ||
        urlCandidates[0] ||
        '';
      if (preferredUrl) {
        const customKeyRe = /(?:"api_key"|'api_key'|\bapi_key)\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9_-]{15,120})["'`]?/gi;
        let ckm: RegExpExecArray | null;
        while ((ckm = customKeyRe.exec(text)) !== null) {
          const candKey = ckm[1];
          if (!isPlausibleCustomRelayKey(candKey)) continue;
          addOtherGatewayOrTokenEntry(
            'relay',
            preferredUrl,
            candKey,
            {
              statusHint: /->\s*200|HTTP\s*200|实测|可用/i.test(text) ? '200' : '',
              summaryHint: String(f.name || f.title || '自定义 LLM 网关 Key').slice(0, 80),
            },
            fSrc,
            fNote,
          );
        }
      }
    }
  }

  // 2c. Safety-net extraction from synced task markdown reports
  for (const r of reports) {
    if (!r.markdown || !r.markdown.trim()) continue;
    const sMeta = sessions.find((s) => s.node_id === r.node_id && s.task_id === r.task_id);
    scanTextForSecrets(
      r.markdown,
      {
        node_id: r.node_id,
        node_name: r.node_name || sMeta?.node_name || r.node_id,
        task_id: r.task_id,
        task_name: r.task_name || sMeta?.task_name,
      },
      `从任务最终报告 #${r.task_id} 自动提取`,
    );
  }

  // 2c-fallback. Conservative same-session cross-activity pairing fallback
  // Pairs Azure resource+key, AWS AKIA+SecretKey, and enriches URL-less generic_sk within adjacent steps of the SAME session_key.
  if (activities.length > 1) {
    const OFFICIAL_OR_LOCAL_RELAY_RE =
      /^https?:\/\/(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|api\.groq\.com|api\.deepseek\.com|github\.com|example\.com|example\.org|localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i;

    const pairedAzureKeys = new Set<string>();
    for (const meta of azureDedupIndex.values()) {
      pairedAzureKeys.add(meta.apiKey);
    }

    const pairedAwsAks = new Set<string>();
    const usedAwsSecrets = new Set<string>();
    for (const item of map.values()) {
      if (item.kind !== 'aws_ak') continue;
      const [ak = '', sk = ''] = item.secret.split('|');
      if (ak) pairedAwsAks.add(ak);
      if (sk) usedAwsSecrets.add(sk);
    }

    const sessionGroups = new Map<string, Array<{ act: ArchivedActivityRecord; text: string }>>();
    const groupsByTask = new Map<string, Array<Array<{ act: ArchivedActivityRecord; text: string }>>>();

    for (const act of activities) {
      const groupKey = `${act.node_id}:${act.task_id}:${act.session_key || act.intent_id || 'main'}`;
      let list = sessionGroups.get(groupKey);
      if (!list) {
        list = [];
        sessionGroups.set(groupKey, list);
        const taskKey = `${act.node_id}:${act.task_id}`;
        let tLists = groupsByTask.get(taskKey);
        if (!tLists) {
          tLists = [];
          groupsByTask.set(taskKey, tLists);
        }
        tLists.push(list);
      }
      list.push({
        act,
        text: unwrapBacktickSoftWrappedTokens(`${act.summary}\n${act.detail}`),
      });
    }

    for (const group of sessionGroups.values()) {
      group.sort((a, b) => a.act.seq - b.act.seq);
      if (group.length < 2) continue;

      // 1) Azure split pairing (<= 6 seq distance, exactly 1 unique Azure resource in window)
      const azResRe =
        /https?:\/\/[a-z0-9][a-z0-9.-]*\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com|azure-api\.net)(?:\/[^\s"'`<>|)\\]*)?/gi;
      const azExplicitKeyRe =
        /(?:azure[_-]?(?:openai[_-]?)?(?:api[_-]?)?key|azureOpenAiKey|ocp-apim-subscription-key)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?([A-Fa-f0-9]{32}|[A-Za-z0-9]{64,96})(?=$|[\s\\"'`,;)\]}])/gi;
      const azFoundryRe = /\b([A-Za-z0-9]{20,}JQQJ99[A-Za-z0-9]{10,})\b/g;

      const parsedGroup = group.map(({ act, text }) => {
        const resources = new Set<string>();
        azResRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = azResRe.exec(text)) !== null) {
          const norm = normalizeAzureResourceUrl(m[0]);
          if (norm) resources.add(norm.resource);
        }
        const azKeys = new Set<string>();
        azExplicitKeyRe.lastIndex = 0;
        while ((m = azExplicitKeyRe.exec(text)) !== null) {
          if (isPlausibleAzureApiKey(m[1])) azKeys.add(m[1]);
        }
        azFoundryRe.lastIndex = 0;
        while ((m = azFoundryRe.exec(text)) !== null) {
          if (isPlausibleAzureApiKey(m[1])) azKeys.add(m[1]);
        }
        return { act, text, resources: Array.from(resources), azKeys: Array.from(azKeys) };
      });

      for (const entry of parsedGroup) {
        if (entry.azKeys.length === 0) continue;
        const nearbyResources = new Map<string, ArchivedActivityRecord>();
        for (const other of parsedGroup) {
          if (Math.abs(other.act.seq - entry.act.seq) > 6) continue;
          for (const resUrl of other.resources) {
            if (!nearbyResources.has(resUrl)) {
              nearbyResources.set(resUrl, other.act);
            }
          }
        }
        if (nearbyResources.size !== 1) continue;
        const [[onlyResource, resAct]] = Array.from(nearbyResources.entries());
        const sMeta = sessions.find((s) => s.node_id === entry.act.node_id && s.task_id === entry.act.task_id);
        for (const k of entry.azKeys) {
          if (pairedAzureKeys.has(k)) continue;
          addAzureEntry(
            onlyResource,
            k,
            { structured: false, rawContext: `cross_seq=${resAct.seq}->${entry.act.seq}` },
            {
              node_id: entry.act.node_id,
              node_name: entry.act.node_name,
              task_id: entry.act.task_id,
              task_name: sMeta?.task_name,
              seq: entry.act.seq,
            },
            `同会话邻近消息自动配对 (#${resAct.seq} + #${entry.act.seq})`,
          );
          pairedAzureKeys.add(k);
        }
      }

      // 2) AWS AKIA split pairing (<= 3 seq distance, explicitly labeled AKIA + labeled SecretKey)
      const awsAkExplicitRe =
        /(?:aws_access_key_id|access_?key_?id|accessKeyId)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?(AKIA[0-9A-Z]{16})(?=$|[\s\\"'`,;)\]}])/gi;
      const awsSkExplicitRe =
        /(?:aws_secret_access_key|secret_?access_?key|secretAccessKey)\s*(?:\\?["'`*]{1,2})?\s*[:=]\s*(?:\\?["'`*]{1,2})?([A-Za-z0-9/+=]{40})(?=$|[\s\\"'`,;)\]}])/gi;

      const awsGroup = group.map(({ act, text }) => {
        const aks = new Set<string>();
        const sks = new Set<string>();
        awsAkExplicitRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = awsAkExplicitRe.exec(text)) !== null) {
          aks.add(m[1]);
        }
        awsSkExplicitRe.lastIndex = 0;
        while ((m = awsSkExplicitRe.exec(text)) !== null) {
          if (isPlausibleAwsSecretKey(m[1])) sks.add(m[1]);
        }
        const reg = AWS_REGION_RE.exec(text)?.[1] || '';
        return { act, aks: Array.from(aks), sks: Array.from(sks), reg };
      });

      for (const akEntry of awsGroup) {
        for (const ak of akEntry.aks) {
          if (pairedAwsAks.has(ak)) continue;
          const nearbyUnusedSks = new Map<string, { act: ArchivedActivityRecord; reg: string }>();
          for (const skEntry of awsGroup) {
            if (Math.abs(skEntry.act.seq - akEntry.act.seq) > 3) continue;
            for (const sk of skEntry.sks) {
              if (usedAwsSecrets.has(sk)) continue;
              if (!nearbyUnusedSks.has(sk)) {
                nearbyUnusedSks.set(sk, { act: skEntry.act, reg: akEntry.reg || skEntry.reg || 'us-east-1' });
              }
            }
          }
          if (nearbyUnusedSks.size !== 1) continue;
          const [[onlySk, skMeta]] = Array.from(nearbyUnusedSks.entries());
          const sMeta = sessions.find((s) => s.node_id === akEntry.act.node_id && s.task_id === akEntry.act.task_id);
          addAwsEntry(
            ak,
            onlySk,
            { region: skMeta.reg, rawContext: `cross_seq=${akEntry.act.seq}+${skMeta.act.seq}` },
            {
              node_id: akEntry.act.node_id,
              node_name: akEntry.act.node_name,
              task_id: akEntry.act.task_id,
              task_name: sMeta?.task_name,
              seq: akEntry.act.seq,
            },
            `同会话邻近消息自动配对 (#${akEntry.act.seq} + #${skMeta.act.seq})`,
          );
          pairedAwsAks.add(ak);
          usedAwsSecrets.add(onlySk);
        }
      }
    }

    // 3) generic_sk nearby base_url enrichment (<= 3 seq distance in same session_key, exactly 1 unique custom URL)
    const relayUrlRe =
      /(?:OPENAI_API_BASE|OPENAI_BASE_URL|BASE_URL|API_BASE|API_URL|ENDPOINT|GATEWAY|base_url|baseURL|apiUrl|apiBase|openai_api_base)\s*(?:\\?["'`])?\s*[:=]\s*(?:\\?["'`])?(https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)/gi;

    for (const item of map.values()) {
      if (item.kind !== 'generic_sk') continue;
      const ctxUrls = (item.context_snippet || '').match(/https?:\/\/[^\s"'`<>|)\\]+/gi) || [];
      if (ctxUrls.some((u) => !OFFICIAL_OR_LOCAL_RELAY_RE.test(u))) continue;

      const candidateUrls = new Set<string>();
      for (const src of item.sources) {
        if (src.seq === undefined) continue;
        const taskGroups = groupsByTask.get(`${src.node_id}:${src.task_id}`) || [];
        for (const group of taskGroups) {
          const anchor = group.find((g) => g.act.seq === src.seq && g.text.includes(item.secret));
          if (!anchor) continue;
          for (const peer of group) {
            if (Math.abs(peer.act.seq - src.seq) > 3) continue;
            relayUrlRe.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = relayUrlRe.exec(peer.text)) !== null) {
              const cleanUrl = m[1].replace(/[.,;'"`)\]]+$/, '').replace(/\/+$/, '');
              if (cleanUrl && !OFFICIAL_OR_LOCAL_RELAY_RE.test(cleanUrl)) {
                candidateUrls.add(cleanUrl.slice(0, 180));
              }
            }
          }
        }
      }
      if (candidateUrls.size === 1) {
        const [onlyRelayUrl] = Array.from(candidateUrls);
        item.context_snippet = mergeContextSnippets(item.context_snippet, `base_url=${onlyRelayUrl}`);
      }
    }
  }

  // 2d. Upgrade/dedup AWS AKIA/ASIA entries by access key ID (preferring paired AK|SECRET|region, collapsing duplicate STS tokens)
  const awsByAk = new Map<string, { mapKey: string; item: AggregatedCredentialItem }>();
  for (const [k, item] of Array.from(map.entries())) {
    if (item.kind !== 'aws_ak') continue;
    const ak = item.secret.split('|')[0];
    if (!ak) continue;
    const prev = awsByAk.get(ak);
    if (!prev) {
      awsByAk.set(ak, { mapKey: k, item });
      continue;
    }
    const curHasSecret = item.secret.includes('|');
    const prevHasSecret = prev.item.secret.includes('|');
    const keepCur = curHasSecret && !prevHasSecret;
    const winner = keepCur ? item : prev.item;
    const loser = keepCur ? prev.item : item;
    winner.context_snippet = mergeContextSnippets(winner.context_snippet, loser.context_snippet);
    for (const src of loser.sources) {
      if (!winner.sources.some((s) => isSameCredentialSource(s, src))) {
        winner.sources.push(src);
      }
    }
    map.delete(keepCur ? prev.mapKey : k);
    if (keepCur) awsByAk.set(ak, { mapKey: k, item });
  }

  // 2e. Remove mispaired Azure entries: if the same apiKey has a structured positive entry on Endpoint A,
  // drop noisy unstructured / negative-status entries for that SAME apiKey on a different Endpoint B.
  const azureByKey = new Map<string, Array<(typeof azureDedupIndex extends Map<string, infer V> ? V : never)>>();
  for (const meta of azureDedupIndex.values()) {
    const arr = azureByKey.get(meta.apiKey) || [];
    arr.push(meta);
    azureByKey.set(meta.apiKey, arr);
  }
  for (const group of azureByKey.values()) {
    if (group.length < 2) continue;
    const hasPositive = group.some((g) => g.structuredPositive);
    if (!hasPositive) continue;
    for (const entry of group) {
      if (!entry.structuredPositive) {
        map.delete(entry.mapKey);
      }
    }
  }

  collapseTruncatedCredentials(map);

  // 3. Enrich extracted keys with same-task summary tables citing a masked form (e.g. sk-9A8b...5Q4r)
  if (map.size > 0 && activities.length > 0) {
    const byTask = new Map<string, ArchivedActivityRecord[]>();
    for (const a of activities) {
      const k = `${a.node_id}:${a.task_id}`;
      let arr = byTask.get(k);
      if (!arr) {
        arr = [];
        byTask.set(k, arr);
      }
      arr.push(a);
    }
    for (const arr of byTask.values()) {
      arr.sort((x, y) => x.seq - y.seq);
    }

    for (const item of map.values()) {
      if (!item.secret || item.secret.length < 14) continue;
      const src = item.sources[0];
      if (!src) continue;
      const taskActs = byTask.get(`${src.node_id}:${src.task_id}`);
      if (!taskActs || taskActs.length === 0) continue;

      const suffix4 = item.secret.slice(-4);
      const prefix6 = item.secret.slice(0, Math.min(6, item.secret.length));
      for (let i = taskActs.length - 1; i >= 0; i--) {
        const act = taskActs[i];
        if (src.seq !== undefined && act.seq === src.seq) continue;
        const body = `${act.summary}\n${act.detail}`;
        if (!body.includes(suffix4) || !body.includes(prefix6) || !VERDICT_HINT_RE.test(body)) {
          continue;
        }
        // Extract the specific line mentioning prefix6...suffix4 to prevent cross-row bleed in tables
        for (const rawLine of body.split(/\r?\n/)) {
          if (rawLine.includes(suffix4) && rawLine.includes(prefix6) && VERDICT_HINT_RE.test(rawLine)) {
            const cleanedLine = rawLine.split(item.secret).join('<<TARGET_KEY>>').trim().slice(0, 360);
            item.context_snippet = mergeContextSnippets(item.context_snippet, cleanedLine);
            break;
          }
        }
        break;
      }
    }
  }

  return Array.from(map.values());
}

/**
 * Merges multiple independently extracted per-task credential batches with the same
 * cross-task deduplication semantics as extractCredentialsAndKeys (sources union,
 * context snippet merge, AWS AKIA/ASIA paired-over-bare preference, Azure resource+key collapse).
 * Always shallow-clones items so cached per-task arrays are never mutated.
 */
export function mergeExtractedCredentialBatches(
  batches: AggregatedCredentialItem[][],
): AggregatedCredentialItem[] {
  const map = new Map<string, AggregatedCredentialItem>();
  const azureByResourceKey = new Map<string, { mapKey: string; item: AggregatedCredentialItem }>();

  for (const batch of batches) {
    for (const rawItem of batch) {
      if (rawItem.kind === 'azure_openai_key' || rawItem.kind === 'azure_claude_key') {
        const parts = (rawItem.secret || '').split('|');
        const resKey = `${(parts[0] || '').trim().toLowerCase()}::${(parts[1] || '').trim()}`;
        const existingAzure = resKey !== '::' ? azureByResourceKey.get(resKey) : undefined;
        if (existingAzure) {
          existingAzure.item.context_snippet = mergeContextSnippets(
            existingAzure.item.context_snippet,
            rawItem.context_snippet,
          );
          for (const src of rawItem.sources || []) {
            if (!existingAzure.item.sources.some((s) => isSameCredentialSource(s, src))) {
              existingAzure.item.sources.push({ ...src });
            }
          }
          continue;
        }
      }

      const dedupKey = `${rawItem.source}::${rawItem.kind}::${rawItem.domain}::${rawItem.username}::${rawItem.secret}`;
      const existing = map.get(dedupKey);
      if (!existing) {
        const cloned: AggregatedCredentialItem = {
          ...rawItem,
          sources: (rawItem.sources || []).map((s) => ({ ...s })),
        };
        map.set(dedupKey, cloned);
        if (rawItem.kind === 'azure_openai_key' || rawItem.kind === 'azure_claude_key') {
          const parts = (rawItem.secret || '').split('|');
          const resKey = `${(parts[0] || '').trim().toLowerCase()}::${(parts[1] || '').trim()}`;
          if (resKey !== '::') azureByResourceKey.set(resKey, { mapKey: dedupKey, item: cloned });
        }
      } else {
        existing.context_snippet = mergeContextSnippets(existing.context_snippet, rawItem.context_snippet);
        for (const src of rawItem.sources || []) {
          if (!existing.sources.some((s) => isSameCredentialSource(s, src))) {
            existing.sources.push({ ...src });
          }
        }
      }
    }
  }

  // Collapse cross-task AWS AKIA/ASIA entries preferring paired AK|SECRET over bare AK
  const awsByAk = new Map<string, { mapKey: string; item: AggregatedCredentialItem }>();
  for (const [k, item] of Array.from(map.entries())) {
    if (item.kind !== 'aws_ak') continue;
    const ak = item.secret.split('|')[0];
    if (!ak) continue;
    const prev = awsByAk.get(ak);
    if (!prev) {
      awsByAk.set(ak, { mapKey: k, item });
      continue;
    }
    const curHasSecret = item.secret.includes('|');
    const prevHasSecret = prev.item.secret.includes('|');
    const keepCur = curHasSecret && !prevHasSecret;
    const winner = keepCur ? item : prev.item;
    const loser = keepCur ? prev.item : item;
    winner.context_snippet = mergeContextSnippets(winner.context_snippet, loser.context_snippet);
    for (const src of loser.sources) {
      if (!winner.sources.some((s) => isSameCredentialSource(s, src))) {
        winner.sources.push(src);
      }
    }
    map.delete(keepCur ? prev.mapKey : k);
    if (keepCur) awsByAk.set(ak, { mapKey: k, item });
  }

  collapseTruncatedCredentials(map);

  return Array.from(map.values());
}

export function csvEscape(value: unknown): string {
  const text = String(value ?? '');
  const safe = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(text) ? "'" + text : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function markdownCell(value: string): string {
  return escapeHtml(value || '-')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/([\\`*_[\]~|])/g, '\\$1');
}

export function renderCredentialsExport(
  items: AggregatedCredentialItem[],
  format: 'csv' | 'md' | 'json',
): string {
  if (format === 'json') {
    return JSON.stringify({ exported_at: new Date().toISOString(), count: items.length, credentials: items }, null, 2);
  }
  if (format === 'csv') {
    const hasAiTags = items.some((it) => Boolean(it.ai_tag));
    const rows = [
      hasAiTags
        ? 'source,kind,label,domain,username,secret,sources,note,ai_tier,ai_sub_provider,ai_base_url,ai_summary,openai_tier,openai_credits_risk'
        : 'source,kind,label,domain,username,secret,sources,note',
    ];
    for (const it of items) {
      const srcs = it.sources.map((s) => `${s.node_name}#${s.task_id}`).join('; ');
      const baseCols = [it.source, it.kind, it.label, it.domain, it.username, it.secret, srcs, it.note];
      const grp = hasAiTags ? inferSupplyProviderKey(it) : 'other';
      const tierAdvice = hasAiTags
        ? estimateProviderTierAdvice(grp, it.ai_tag?.rate_limit_tpm, it.ai_tag?.rate_limit_rpm)
        : null;
      const oaiRisk = hasAiTags ? assessOpenAiCreditsRisk(it) : null;
      const allCols = hasAiTags
        ? [
            ...baseCols,
            it.ai_tag?.tier || '',
            it.ai_tag?.sub_provider || '',
            it.ai_tag?.base_url || '',
            it.ai_tag?.summary || '',
            tierAdvice?.tierBadge || '',
            oaiRisk ? `${oaiRisk.level}:${oaiRisk.badge}` : '',
          ]
        : baseCols;
      rows.push(allCols.map(csvEscape).join(','));
    }
    return rows.join('\n');
  }
  const lines = [
    '# ARTEX 集群提取凭据与 Key 汇总',
    '',
    '| 来源类型 | 标签 | 域名 / 服务 | 用户名 | Secret / Key | 来源节点任务 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const it of items) {
    const srcs = it.sources.map((s) => `${s.node_name} (#${s.task_id})`).join(', ');
    const cells = [it.source, it.label, it.domain, it.username, it.secret, srcs, it.note];
    lines.push(`| ${cells.map(markdownCell).join(' | ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function normalizeDispatchGroups(params: BatchDispatchParams): DispatchGroupInput[] {
  if (Array.isArray(params.groups) && params.groups.length > 0) {
    return params.groups;
  }
  return [
    {
      id: 'default',
      label: params.template_name || '默认分发组',
      template_id: params.template_id,
      template_name: params.template_name,
      targets_text: params.targets_text || '',
      node_ids: params.node_ids,
      tag_filter: params.tag_filter,
      strategy: params.strategy || 'least_busy',
      name_template: params.name_template,
      category: params.category,
      description_template: params.description_template,
      goal_template: params.goal_template,
      intercept_rules: params.intercept_rules,
      credentials: params.credentials,
      source_task_ids: params.source_task_ids,
      attachment_ids: params.attachment_ids,
      scope_mode: params.scope_mode || 'auto',
      timeout_seconds: params.timeout_seconds,
      plan_heartbeat_seconds: params.plan_heartbeat_seconds,
      target_gate: params.target_gate,
      target_gate_mode: params.target_gate_mode,
      seed_first_intent: params.seed_first_intent,
      llm_rotate: params.llm_rotate,
      coverage_enabled: params.coverage_enabled,
    },
  ];
}

export interface MultiGroupAssignment {
  groupIndex: number;
  groupLabel: string;
  group: DispatchGroupInput;
  node: NodePublic;
  target: ParsedTarget;
}

export interface MultiGroupPlan {
  assignments: MultiGroupAssignment[];
  overlapNodes: Array<{ node_id: string; node_name: string; groups: string[] }>;
  totalTargets: number;
  involvedNodeIds: string[];
}

export function buildMultiGroupDispatchPlan(
  groups: DispatchGroupInput[],
  allNodes: NodePublic[],
  initialActiveCounts: Record<string, number> = {},
): MultiGroupPlan {
  const counts: Record<string, number> = { ...initialActiveCounts };
  const readyNodes = allNodes.filter(
    (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
  );
  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
  const nodeGroupsMap = new Map<string, Set<string>>();
  const assignments: MultiGroupAssignment[] = [];
  let totalTargets = 0;

  for (let idx = 0; idx < groups.length; idx++) {
    const group = groups[idx];
    const groupLabel = (group.label || group.template_name || `分组 #${idx + 1}`).trim();
    const targets = parseTargetsText(group.targets_text || '');
    totalTargets += targets.length;
    if (targets.length === 0) continue;

    const candidateNodes =
      Array.isArray(group.node_ids) && group.node_ids.length > 0
        ? group.node_ids.map((id) => nodeMap.get(id)).filter((n): n is NodePublic => Boolean(n))
        : readyNodes;

    const assigned = assignTargetsToNodes(
      targets,
      candidateNodes,
      group.strategy || 'least_busy',
      counts,
      group.tag_filter,
    );

    for (const item of assigned) {
      counts[item.node.id] = (counts[item.node.id] ?? 0) + 1;
      let set = nodeGroupsMap.get(item.node.id);
      if (!set) {
        set = new Set<string>();
        nodeGroupsMap.set(item.node.id, set);
      }
      set.add(groupLabel);
      assignments.push({
        groupIndex: idx,
        groupLabel,
        group,
        node: item.node,
        target: item.target,
      });
    }
  }

  const overlapNodes: Array<{ node_id: string; node_name: string; groups: string[] }> = [];
  for (const [nodeId, groupSet] of nodeGroupsMap.entries()) {
    if (groupSet.size > 1) {
      overlapNodes.push({
        node_id: nodeId,
        node_name: nodeMap.get(nodeId)?.name || nodeId,
        groups: Array.from(groupSet),
      });
    }
  }

  return {
    assignments,
    overlapNodes,
    totalTargets,
    involvedNodeIds: Array.from(nodeGroupsMap.keys()),
  };
}

export function deriveSandboxAttachmentPath(fileName: string): string {
  const normalized = String(fileName || '').replace(/\\/g, '/').trim();
  const base = normalized.split('/').filter(Boolean).pop() || '';
  if (!base || base === '.' || base === '..') return '';
  return `/workspace/main/uploads/${base}`;
}

export function deriveTaskRelativeAttachmentPath(fileName: string): string {
  const normalized = String(fileName || '').replace(/\\/g, '/').trim();
  const base = normalized.split('/').filter(Boolean).pop() || '';
  if (!base || base === '.' || base === '..') return '';
  return `uploads/${base}`;
}

export function formatAttachmentsDescriptionBlock(
  uploaded: Array<{ name: string; abs?: string; path: string }>,
  opts?: { sandbox?: boolean },
): string {
  if (!uploaded || uploaded.length === 0) return '';
  const useSandbox = opts?.sandbox !== false;
  const lines = uploaded.map((u) => {
    const primary = u.abs || u.path;
    if (!useSandbox) {
      const relPath = deriveTaskRelativeAttachmentPath(u.name || primary);
      if (relPath && primary !== relPath) {
        return `- ${u.name}: ${primary}（主会话相对路径：${relPath}，子 Worker 相对路径：../${relPath}）`;
      }
      return `- ${u.name}: ${primary}（子 Worker 相对路径：../${primary}）`;
    }
    const sandboxPath = deriveSandboxAttachmentPath(u.name || primary);
    if (sandboxPath && primary !== sandboxPath && !primary.startsWith('/workspace/')) {
      return `- ${u.name}: ${primary}（Docker 沙箱内可读路径：${sandboxPath}）`;
    }
    return `- ${u.name}: ${primary}`;
  });
  return `\n\n附件文件（供 Worker 用 Read/Bash 打开）：\n${lines.join('\n')}`;
}

export function appendSandboxAttachmentHints(
  description: string,
  uploaded: Array<{ name: string; abs?: string; path: string }>,
  opts?: { sandbox?: boolean },
): string {
  if (!uploaded || uploaded.length === 0) return description;
  const useSandbox = opts?.sandbox !== false;
  if (!useSandbox) {
    if (description.includes('任务工作区内附件相对路径')) return description;
    const missingRel: Array<{ name: string; relPath: string }> = [];
    for (const u of uploaded) {
      const primary = u.abs || u.path;
      const relPath = deriveTaskRelativeAttachmentPath(u.name || primary);
      if (relPath) {
        missingRel.push({ name: u.name || relPath.split('/').pop() || 'attachment', relPath });
      }
    }
    if (missingRel.length === 0) return description;
    const relLines = missingRel.map((m) => `- ${m.name}: ${m.relPath}（子 Worker 目录可读 ../${m.relPath}）`);
    return `${description}\n\n任务工作区内附件相对路径（Agent 工作目录可直接读取）：\n${relLines.join('\n')}`;
  }
  const missing: Array<{ name: string; sandboxPath: string }> = [];
  for (const u of uploaded) {
    const primary = u.abs || u.path;
    const sandboxPath = deriveSandboxAttachmentPath(u.name || primary);
    if (sandboxPath && !description.includes(sandboxPath)) {
      missing.push({ name: u.name || sandboxPath.split('/').pop() || 'attachment', sandboxPath });
    }
  }
  if (missing.length === 0) return description;
  const lines = missing.map((m) => `- ${m.name}: ${m.sandboxPath}`);
  return `${description}\n\nDocker 沙箱内附件路径（Worker 容器可直接读取）：\n${lines.join('\n')}`;
}

export function deriveSessionKeyFromActivity(act: Record<string, unknown>): string {
  const intentId = act.intent_id;
  if (intentId !== undefined && intentId !== null && String(intentId).trim() !== '') {
    return `intent:${String(intentId).trim()}`;
  }
  const worker = String(act.worker || '').trim();
  if (worker === 'planner') return 'plan';
  return 'main';
}

export function renderSessionArchiveMarkdown(
  meta: { nodeName: string; taskId: string; taskName?: string },
  activities: ArchivedActivityRecord[],
): string {
  const lines: string[] = [
    `# ARTEX Agent 会话归档 · ${markdownCell(meta.taskName || `Task #${meta.taskId}`)}`,
    '',
    `- **节点**: ${markdownCell(meta.nodeName)}`,
    `- **Task ID**: ${markdownCell(meta.taskId)}`,
    `- **归档条数**: ${activities.length}`,
    '',
    '---',
    '',
  ];
  for (const a of activities) {
    const header = `### [#${a.seq}] ${a.worker || 'agent'} · ${a.kind}${a.tool ? ` (${a.tool})` : ''} · ${a.ts}`;
    lines.push(escapeHtml(header));
    if (a.summary) lines.push('', a.summary.replace(/</g, '&lt;'));
    if (a.detail && a.detail !== a.summary) {
      let width = 3;
      for (const run of a.detail.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
      const fence = '`'.repeat(width);
      lines.push('', fence + 'text', a.detail, fence);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderClusterHtmlReport(input: ClusterReportInput): string {
  const findingRows = input.findings
    .map((f) => {
      const sev = String(f.severity || f.Severity || 'info').toUpperCase();
      const title = escapeHtml(f.title || f.name || '-');
      const cls = escapeHtml(f.vuln_class || f.category || '-');
      const assets = escapeHtml(extractFindingAssetsText(f) || '-');
      const sources = escapeHtml(
        Array.isArray(f._sources)
          ? (f._sources as DedupFindingSource[]).map((s) => s.node_name).join(', ')
          : f._node_name || f.node_name || '-',
      );
      const status = escapeHtml(f.status || '-');
      return `<tr><td><span class="badge sev-${escapeHtml(sev.toLowerCase())}">${escapeHtml(sev)}</span></td><td>${title}</td><td>${cls}</td><td><code>${assets}</code></td><td>${sources}</td><td>${status}</td></tr>`;
    })
    .join('\n');

  const taskRows = input.tasks
    .map(
      (t) =>
        `<tr><td>${escapeHtml(t._node_name || t.node_name || '-')}</td><td><code>${escapeHtml(t.id || '-')}</code></td><td>${escapeHtml(t.status || '-')}</td><td>${escapeHtml(t.description || t.goal || '-')}</td><td>${escapeHtml(t.goals_met ?? 0)}/${escapeHtml(t.goals_total ?? 0)}</td></tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>ARTEX 分布式集群渗透汇总报告</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 32px; line-height: 1.5; }
  h1, h2 { color: #f8fafc; }
  .meta { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px 16px; min-width: 140px; }
  .card .k { font-size: 12px; color: #94a3b8; }
  .card .v { font-size: 20px; font-weight: 700; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; margin-bottom: 32px; font-size: 13px; background: #1e293b; }
  th, td { border: 1px solid #334155; padding: 8px 10px; text-align: left; }
  th { background: #0f172a; color: #94a3b8; }
  code { font-family: ui-monospace, monospace; font-size: 12px; color: #a5b4fc; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; }
  .sev-critical { background: #7f1d1d; color: #fecaca; }
  .sev-high { background: #7c2d12; color: #fed7aa; }
  .sev-medium { background: #78350f; color: #fde68a; }
  .sev-low { background: #0c4a6e; color: #bae6fd; }
  .sev-info { background: #334155; color: #cbd5e1; }
</style>
</head>
<body>
  <h1>ARTEX 分布式集群渗透汇总报告</h1>
  <p>生成时间：${escapeHtml(input.generatedAt)} · 模式：${input.deduplicated ? '跨节点去重' : '原始全量'}</p>
  <div class="meta">
    <div class="card"><div class="k">已同步节点</div><div class="v">${escapeHtml(input.nodesSynced)}</div></div>
    <div class="card"><div class="k">任务总数</div><div class="v">${escapeHtml(input.tasks.length)}</div></div>
    <div class="card"><div class="k">漏洞总数</div><div class="v">${escapeHtml(input.findings.length)}</div></div>
    <div class="card"><div class="k">Critical / High</div><div class="v">${escapeHtml(input.severityCounts.critical ?? 0)} / ${escapeHtml(input.severityCounts.high ?? 0)}</div></div>
  </div>
  <h2>一、漏洞发现汇总</h2>
  <table>
    <thead><tr><th>严重度</th><th>漏洞标题</th><th>类型</th><th>关联资产</th><th>来源节点</th><th>状态</th></tr></thead>
    <tbody>${findingRows || '<tr><td colspan="6">暂无漏洞数据</td></tr>'}</tbody>
  </table>
  <h2>二、集群任务列表</h2>
  <table>
    <thead><tr><th>来源节点</th><th>任务 ID</th><th>状态</th><th>描述 / 目标</th><th>Goals</th></tr></thead>
    <tbody>${taskRows || '<tr><td colspan="5">暂无任务数据</td></tr>'}</tbody>
  </table>
</body>
</html>
`;
}

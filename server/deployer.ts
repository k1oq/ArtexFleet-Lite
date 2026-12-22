import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { probeDirectArtexUrl, type ArtexClient } from './artex-client.js';
import { formatConflictOwnersSummary, type AssetHubSyncService } from './asset-hub-sync.js';
import type { FleetConfig } from './config.js';
import { ROTATION_POOL_TEMPLATE_ORDER } from './credential-rotation-pool.js';
import { generateArtexPassword, generateRandomSecret, sha256File } from './crypto.js';
import {
  classifyArchivedActivityCredSignal,
  normalizeHeartbeatSeconds,
  normalizeTargetGatePair,
  normalizeTaskLifecycleStatus,
  type FleetDB,
  matchBlockedHostProfileInMap,
} from './db.js';
import {
  appendSandboxAttachmentHints,
  buildMultiGroupDispatchPlan,
  computeCredentialTagKey,
  extractCredentialsAndKeys,
  formatAttachmentsDescriptionBlock,
  inferTaskScope,
  normalizeDispatchGroups,
} from './phase3.js';
import { runPreflight } from './preflight.js';
import { countFindingsFromReportMarkdown } from './reports.js';
import { taskTiming } from './task-time.js';
import { SSHConnection, shellQuote } from './ssh.js';
import { buildRemoteTaskDiskScanScript, parseRemoteTaskDiskScanOutput } from './task-cleanup.js';

export const CURATED_SKILL_VISIBILITY_V2: Readonly<Record<string, readonly string[]>> = {};

export const RETIRED_SKILL_NAMES: readonly string[] = [
  'api-recon',
  'api-security',
  'bbot-recon',
  'codeaudit',
  'edr-bypass-re',
  'ghidra',
  'patch-diff',
  'rea',
  'scopesentry',
  'third-party-code-review',
];

export function buildSkillVisibilitySyncCommand(): string {
  const activeSkills = Object.keys(CURATED_SKILL_VISIBILITY_V2).sort();
  const retiredSql = RETIRED_SKILL_NAMES.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
  const activeClause =
    activeSkills.length > 0
      ? ` OR skill_name NOT IN (${activeSkills.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ')})`
      : '';
  const insertLines: string[] = [];
  for (const skillName of activeSkills) {
    const roles = CURATED_SKILL_VISIBILITY_V2[skillName];
    const rolesSql = roles.map((r) => `'${r.replace(/'/g, "''")}'`).join(', ');
    insertLines.push(
      `INSERT INTO agent_skill_visibility(agent_id, skill_name, enabled) SELECT id, '${skillName}', true FROM agents WHERE key IN (${rolesSql}) ON CONFLICT (agent_id, skill_name) DO NOTHING;`,
    );
  }
  const sql = [
    'BEGIN;',
    `DELETE FROM agent_skill_visibility WHERE skill_name IN (${retiredSql})${activeClause};`,
    ...insertLines,
    `INSERT INTO settings(key, value) VALUES ('artexstar_skill_visibility_v2', 'true') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();`,
    'COMMIT;',
  ].join('\n');

  const retiredRmArgs = RETIRED_SKILL_NAMES.map((s) => shellQuote(`/app/builtin-skills/${s}`)).join(' ');
  return [
    `PGC=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -i postgres | head -n 1 || true)`,
    `if [ -n "$PGC" ]; then`,
    `  HAS_TBL=$(docker exec "$PGC" psql -U artex -d artex -tAc "SELECT to_regclass('public.agent_skill_visibility') IS NOT NULL" 2>/dev/null | tr -d '[:space:]' || true)`,
    `  if [ "$HAS_TBL" = "t" ]; then`,
    `    docker exec -i "$PGC" psql -U artex -d artex -v ON_ERROR_STOP=1 <<'EOSQL' >/dev/null`,
    sql,
    `EOSQL`,
    `    echo "SKILL_VISIBILITY_V2=synced"`,
    `  fi`,
    `fi`,
    `APPC=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -i artex | grep -viE 'postgres|redis|nginx|sandbox' | head -n 1 || true)`,
    `if [ -n "$APPC" ]; then`,
    `  docker exec "$APPC" sh -c ${shellQuote(
      `rm -rf ${retiredRmArgs} 2>/dev/null || true; if [ -f /app/skills/ai-platform-fast-audit/wordlists/api.txt ]; then mkdir -p /opt/wordlists && ln -sfn /app/skills/ai-platform-fast-audit/wordlists/api.txt /opt/wordlists/api.txt; fi; if [ -f /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py ]; then sed -i 's/\\r$//' /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py 2>/dev/null || true; chmod +x /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py; mkdir -p /app/data/tools; ln -sfn /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py /app/data/tools/artex-ai-fastcheck; ln -sfn /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py /usr/local/bin/artex-ai-fastcheck; fi`,
    )} >/dev/null 2>&1 || true`,
    `fi`,
  ].join('\n');
}
import {
  composeArgs,
  extractSetupToken,
  generateNginxRandomSuffix,
  inferVersionFromBundleFilename,
  isV03LiteNode,
  isV03VersionTag,
  isV07PlusVersionTag,
  renderArtexEnv,
  renderBackupArchiveCommand,
  renderDockerInstallScript,
  renderImageComposeYaml,
  renderNginxSetupScript,
  renderSelinuxOverlayYaml,
  renderV04BundleComposeYaml,
  resolveDeployArch,
  resolveDeployResources,
  sanitizeBundleFilename,
  validateNginxOptions,
} from './templates.js';
import type { TunnelManager } from './tunnel.js';
import type { TaskCleanupManager } from './task-cleanup.js';
import type {
  ArchivedActivityRecord,
  BatchDispatchParams,
  BroadcastResultItem,
  BroadcastTarget,
  BundleArmorPresetInfo,
  DeployArch,
  DeployParams,
  FileDispatchBatchRecord,
  InterceptGuardNodeSyncResult,
  JobKind,
  JobNodeRecord,
  JobRecord,
  JobStepState,
  LocalBundleInfo,
  NodeIdleStatus,
  NodePublic,
  NodeSecrets,
  PendingScopeItem,
  SessionIndexRecord,
  StatusHookRuleRecord,
  TargetGateMode,
  TaskCredentialInput,
} from './types.js';
import {
  buildDeduplicatedAssetFile,
  ensureGoalPassesArtexGate,
  extractCredentialsFromBuffer,
  extractCanonicalTargetsFromBuffer,
  extractScopesFromAttachmentBuffer,
} from './xlsx-scope.js';

function isSameReportTaskName(existingName?: string | null, nextName?: string | null): boolean {
  const a = String(existingName || '').trim();
  const b = String(nextName || '').trim();
  return !a || !b || a === b;
}

export type JobStreamEvent =
  | { type: 'snapshot'; job: JobRecord }
  | { type: 'log'; jobId: string; nodeId: string; chunk: string }
  | { type: 'node'; jobId: string; node: JobNodeRecord }
  | { type: 'job'; job: JobRecord };

export interface ForceCompletePendingResume {
  nodeId: string;
  taskId: string;
  sinceMs: number;
  firstSeenBySchedulerMs?: number;
  attempts: number;
  reason: string;
}

function isRetryableTransportError(err: unknown): boolean {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) {
      parts.push(cause.message);
      const code = (cause as Error & { code?: unknown }).code;
      if (typeof code === 'string') parts.push(code);
    } else if (cause && typeof cause === 'object') {
      const rec = cause as { message?: unknown; code?: unknown };
      if (typeof rec.message === 'string') parts.push(rec.message);
      if (typeof rec.code === 'string') parts.push(rec.code);
    }
  } else {
    parts.push(String(err));
  }
  return /fetch failed|econnreset|econnrefused|etimedout|epipe|socket|und_err|other side closed|terminated|network/i.test(
    parts.join(' '),
  );
}

export interface NodeDispatchFairnessStats {
  last_any_at: string;
  last_top_at: string;
  total_count: number;
}

export function isTopPriorityShardFileName(fileName: string): boolean {
  return /_P0?1of\d+/i.test(String(fileName || ''));
}

export function orderIdleStatusesForFairDispatch(
  idleStatuses: NodeIdleStatus[],
  dbStats: ReadonlyMap<string, NodeDispatchFairnessStats>,
  memLastAnyMs: ReadonlyMap<string, number>,
  memLastTopMs: ReadonlyMap<string, number>,
  roundRobinCursor: number,
  nodeById?: ReadonlyMap<string, NodePublic>,
): NodeIdleStatus[] {
  if (idleStatuses.length <= 1) return [...idleStatuses];

  // Build a deterministic, cohort-interleaved ring independent of nodes.created_at DESC.
  const byId = [...idleStatuses].sort((a, b) => a.node_id.localeCompare(b.node_id));
  const buckets = new Map<string, NodeIdleStatus[]>();
  for (const st of byId) {
    const node = nodeById?.get(st.node_id);
    const cohort = node && /star/i.test(node.artex_version || '') ? 'star' : 'std';
    const arr = buckets.get(cohort) || [];
    arr.push(st);
    buckets.set(cohort, arr);
  }

  const interleaved: NodeIdleStatus[] = [];
  const cohortKeys = Array.from(buckets.keys()).sort();
  if (cohortKeys.length > 1) {
    let idx = 0;
    while (interleaved.length < byId.length) {
      for (const key of cohortKeys) {
        const list = buckets.get(key)!;
        if (idx < list.length) interleaved.push(list[idx]);
      }
      idx++;
    }
  } else {
    interleaved.push(...byId);
  }

  const len = interleaved.length;
  const offset = ((Math.floor(roundRobinCursor) % len) + len) % len;
  const ring = [...interleaved.slice(offset), ...interleaved.slice(0, offset)];
  const ringRank = new Map<string, number>();
  ring.forEach((st, i) => ringRank.set(st.node_id, i));

  const parseTimeMs = (raw?: string): number => {
    if (!raw) return 0;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  };

  return [...idleStatuses].sort((a, b) => {
    const aDb = dbStats.get(a.node_id);
    const bDb = dbStats.get(b.node_id);
    const aTopMs = Math.max(parseTimeMs(aDb?.last_top_at), memLastTopMs.get(a.node_id) || 0);
    const bTopMs = Math.max(parseTimeMs(bDb?.last_top_at), memLastTopMs.get(b.node_id) || 0);
    if (aTopMs !== bTopMs) return aTopMs - bTopMs;

    const aAnyMs = Math.max(parseTimeMs(aDb?.last_any_at), memLastAnyMs.get(a.node_id) || 0);
    const bAnyMs = Math.max(parseTimeMs(bDb?.last_any_at), memLastAnyMs.get(b.node_id) || 0);
    if (aAnyMs !== bAnyMs) return aAnyMs - bAnyMs;

    return (ringRank.get(a.node_id) ?? 0) - (ringRank.get(b.node_id) ?? 0);
  });
}

function applyNativeTaskOptions(
  body: Record<string, unknown>,
  opts: {
    timeout_seconds?: number;
    plan_heartbeat_seconds?: number;
    target_gate_mode?: TargetGateMode;
    target_gate?: boolean;
    seed_first_intent?: boolean;
    llm_rotate?: boolean;
    coverage_enabled?: boolean;
  },
): void {
  if (opts.timeout_seconds && opts.timeout_seconds > 0) {
    body.timeout_seconds = opts.timeout_seconds;
  }
  body.plan_heartbeat_seconds = normalizeHeartbeatSeconds(opts.plan_heartbeat_seconds);
  const gate = normalizeTargetGatePair(opts.target_gate_mode, opts.target_gate);
  if (gate.target_gate_mode === 'on') {
    body.target_gate = true;
  } else if (gate.target_gate_mode === 'off') {
    body.target_gate = false;
  }
  if (opts.seed_first_intent !== undefined) body.seed_first_intent = opts.seed_first_intent;
  if (opts.llm_rotate !== undefined) body.llm_rotate = opts.llm_rotate;
  if (opts.coverage_enabled !== undefined) body.coverage_enabled = opts.coverage_enabled;
}

export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  onWorkerError?: (item: T, index: number, err: unknown) => void,
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;

  const loops = Array.from({ length: maxWorkers }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx], idx);
      } catch (err) {
        onWorkerError?.(items[idx], idx, err);
      }
    }
  });

  await Promise.all(loops);
}

function isHighSignalToolResultSummary(summary: string): boolean {
  const s = (summary || '').trim();
  if (!s) return false;
  if (classifyArchivedActivityCredSignal('tool_result', s, '') >= 1) return true;
  return /artex-creds|sk-|AIza|AKIA|ASIA|ABSK|AQ\.Ab8|JQQJ99|claudeAiOauth|PRIVATE KEY|api[_-]?key|apikey|secret|token|credential|decrypted|\.env/i.test(
    s,
  );
}

export async function hydrateLazyActivityDetails(
  artexClient: Pick<ArtexClient, 'getActivityDetail'>,
  node: NodePublic,
  taskId: string,
  items: Array<Record<string, unknown>>,
  existingMap: Map<number, string>,
  opts: { maxText?: number; maxToolResult?: number; highSignalToolResultBudget?: number } = {},
): Promise<Map<number, string>> {
  const maxText = opts.maxText ?? 24;
  const maxToolResult = opts.maxToolResult ?? 12;
  const highSignalBudget = Math.max(0, opts.highSignalToolResultBudget ?? 0);
  const totalToolResultCap = Math.max(maxToolResult, highSignalBudget);
  const resolved = new Map<number, string>();
  const textSeqs: number[] = [];
  const highSignalToolResultSeqs: number[] = [];
  const normalToolResultSeqs: number[] = [];

  for (let i = items.length - 1; i >= 0; i--) {
    const a = items[i];
    const seq = Number(a.seq || 0);
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;

    const inline = typeof a.detail === 'string' ? a.detail : '';
    if (inline) {
      resolved.set(seq, inline);
      continue;
    }
    const cached = existingMap.get(seq) || '';
    if (cached) {
      resolved.set(seq, cached);
      continue;
    }

    const kind = String(a.kind || '');
    if (kind === 'text' || kind === 'result') {
      if (textSeqs.length < maxText) textSeqs.push(seq);
    } else if (kind === 'tool_result') {
      const sum = typeof a.summary === 'string' ? a.summary : '';
      if (isHighSignalToolResultSummary(sum)) {
        if (highSignalToolResultSeqs.length < totalToolResultCap) {
          highSignalToolResultSeqs.push(seq);
        }
      } else if (normalToolResultSeqs.length < maxToolResult) {
        normalToolResultSeqs.push(seq);
      }
    }
  }

  const pickedToolResults = [...highSignalToolResultSeqs];
  if (pickedToolResults.length < maxToolResult) {
    for (const seq of normalToolResultSeqs) {
      if (pickedToolResults.length >= maxToolResult) break;
      pickedToolResults.push(seq);
    }
  }

  const toFetch = Array.from(new Set([...textSeqs, ...pickedToolResults]));
  if (toFetch.length > 0) {
    await runWithConcurrency(toFetch, 4, async (seq) => {
      try {
        const detail = await artexClient.getActivityDetail(node, taskId, seq);
        if (detail) resolved.set(seq, detail);
      } catch {
        // ignore per-activity lazy detail errors safely
      }
    });
  }
  return resolved;
}

const INACTIVE_UNRUN_INTENT_STATES = new Set(['open', 'pending', 'queued']);
const ACTIVE_INTENT_STATES = new Set(['running', 'active', 'claimed']);
const SCOPE_APPROVAL_WAITING_RE =
  /"pending"\s*:\s*\[|待人工审批|待授权|范围扩增|扩域申请|授权范围|不在现有范围|不在本任务.*范围|批准后才会生效|批准后/iu;
const FLEET_SCOPE_NOTIFY_PREFIX = '[ArtexFleet 自动审批通知]';
const PENDING_SCOPE_NOTIFY_MAX_AGE_MS = 30 * 60 * 1000;
const PENDING_SCOPE_DEDUP_TTL_MS = 30 * 60 * 1000;

function parseActivityTimeMs(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).trim();
  if (!s) return null;
  const num = Number(s);
  const ms = Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : Date.parse(s);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Determine whether the task's Main Agent recently requested scope expansion (via `add_task_scope`)
 * or explicitly told the user it is waiting for approval on any of the newly approved scope values.
 * Passive Worker/Planner out-of-scope discoveries leave Main Agent's recent chat history untouched
 * and therefore return `false`, avoiding unnecessary Main Agent LLM turns.
 */
export function shouldNotifyMainAgentForApprovedScopes(
  mainActivities: Array<Record<string, unknown>>,
  approvedValues: string[],
  nowMs = Date.now(),
): boolean {
  if (!Array.isArray(mainActivities) || mainActivities.length === 0) return false;
  const sorted = [...mainActivities].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));

  let lastUserIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const kind = String(sorted[i].kind || '').toLowerCase();
    const role = String(sorted[i].role || '').toLowerCase();
    if (kind === 'user' || role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? sorted.slice(lastUserIdx + 1) : sorted;
  if (tail.length === 0) return false;

  const normalizedValues = approvedValues
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length >= 3);

  const isRecent = (item: Record<string, unknown>): boolean => {
    const tsMs = parseActivityTimeMs(item.ts ?? item.created_at);
    if (tsMs === null) return true;
    return nowMs - tsMs <= PENDING_SCOPE_NOTIFY_MAX_AGE_MS;
  };

  for (let i = tail.length - 1; i >= 0; i--) {
    const item = tail[i];
    if (!isRecent(item)) continue;
    const kind = String(item.kind || '').toLowerCase();
    const tool = String(item.tool || '').toLowerCase();
    const combined = `${String(item.summary || '')}\n${String(item.detail || '')}`;
    const lower = combined.toLowerCase();

    if (tool === 'add_task_scope' && (kind === 'tool_use' || kind === 'tool_result')) {
      if (normalizedValues.length === 0) return true;
      if (normalizedValues.some((v) => lower.includes(v))) return true;
      if (kind === 'tool_result' && SCOPE_APPROVAL_WAITING_RE.test(combined)) return true;
    }

    if (
      (kind === 'text' || kind === 'result' || (kind === 'tool_result' && tool === 'add_intent')) &&
      SCOPE_APPROVAL_WAITING_RE.test(combined)
    ) {
      if (normalizedValues.length === 0 || normalizedValues.some((v) => lower.includes(v))) {
        return true;
      }
    }
  }

  return false;
}

export function buildPendingScopeApprovedMessage(values: string[]): string {
  const unique = Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));
  const shown = unique.slice(0, 8).join(', ');
  const more = unique.length > 8 ? ` 等共 ${unique.length} 个目标` : '';
  const targetPart = shown ? `：${shown}${more}` : '';
  return `${FLEET_SCOPE_NOTIFY_PREFIX} 测试范围扩域申请已由主控自动批准生效${targetPart}。无需等待人工在「待授权」中操作，请立即补建此前因范围拦截失败的意图（add_intent）并继续推进当前任务。`;
}

/**
 * Prioritize which worker intent sessions (`intent:<id>`) should be incrementally synced during
 * `collectSessionIndex`:
 *   1. All currently active (`running` / `active` / `claimed`) workers;
 *   2. Unarchived historical intents (`done` / `exhausted` / `blocked` / `failed` / `paused`) newest-first;
 *   3. Up to 4 most-recently-updated already-archived intents to catch final write-backs or reopened intents.
 * Open/unrun intents are skipped because they have no transcript yet.
 */
export function selectWorkerIntentsForCredentialSync(
  intents: Array<Record<string, unknown>>,
  archivedIntentSessionKeys: Set<string>,
  maxIntents = 12,
): string[] {
  if (!Array.isArray(intents) || intents.length === 0 || maxIntents <= 0) return [];

  type Candidate = { id: string; numId: number; ts: string; active: boolean; archived: boolean };
  const byId = new Map<string, Candidate>();
  for (const it of intents) {
    const id = String(it.id ?? '').trim();
    if (!id) continue;
    const state = String(it.state || it.status || '').toLowerCase();
    if (INACTIVE_UNRUN_INTENT_STATES.has(state)) continue;
    const numId = Number.parseInt(id, 10);
    const ts = String(it.updated_at || it.completed_at || it.created_at || '');
    byId.set(id, {
      id,
      numId: Number.isFinite(numId) ? numId : 0,
      ts,
      active: ACTIVE_INTENT_STATES.has(state),
      archived: archivedIntentSessionKeys.has(`intent:${id}`),
    });
  }

  const sortNewest = (a: Candidate, b: Candidate) => {
    if (a.ts && b.ts && a.ts !== b.ts) return b.ts.localeCompare(a.ts);
    return b.numId - a.numId;
  };

  const all = Array.from(byId.values());
  const active = all.filter((c) => c.active).sort(sortNewest);
  const unarchived = all.filter((c) => !c.active && !c.archived).sort(sortNewest);
  const recentArchived = all.filter((c) => !c.active && c.archived).sort(sortNewest).slice(0, 4);

  const picked: string[] = [];
  for (const group of [active, unarchived, recentArchived]) {
    for (const c of group) {
      if (picked.length >= maxIntents) return picked;
      picked.push(c.id);
    }
  }
  return picked;
}

const INFRA_JOB_KINDS = new Set<JobKind>([
  'deploy',
  'preflight',
  'start',
  'stop',
  'restart',
  'upgrade',
  'uninstall',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function parseDotEnvMap(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}

export function listLocalBundles(bundlesDir: string): LocalBundleInfo[] {
  if (!bundlesDir || !fs.existsSync(bundlesDir)) return [];
  const entries = fs.readdirSync(bundlesDir, { withFileTypes: true });
  const list: Array<LocalBundleInfo & { mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.') || entry.name.includes('.part-')) continue;
    if (!/\.(?:tar\.gz|tgz)$/i.test(entry.name)) continue;
    try {
      const safe = sanitizeBundleFilename(entry.name);
      const st = fs.statSync(path.join(bundlesDir, safe));
      if (st.size <= 0) continue;
      list.push({
        filename: safe,
        version: inferVersionFromBundleFilename(safe),
        size_bytes: st.size,
        updated_at: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // skip invalid names
    }
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return list.map(({ mtimeMs: _mtime, ...rest }) => rest);
}

function parseTarOctalOrBase256(buf: Buffer, offset: number, length: number): number {
  const slice = buf.subarray(offset, offset + length);
  if (slice.length > 0 && (slice[0] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < slice.length; i++) {
      val = val * 256 + slice[i];
    }
    return val;
  }
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxPath(payload: Buffer): string {
  const text = payload.toString('utf8');
  let idx = 0;
  while (idx < text.length) {
    const sp = text.indexOf(' ', idx);
    if (sp <= idx) break;
    const recLen = Number.parseInt(text.slice(idx, sp), 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    const rec = text.slice(sp + 1, idx + recLen).replace(/\n$/, '');
    const eq = rec.indexOf('=');
    if (eq > 0 && rec.slice(0, eq) === 'path') {
      return rec.slice(eq + 1);
    }
    idx += recLen;
  }
  return '';
}

function parseArmorPresetsFromDefaultsJson(buf: Buffer): BundleArmorPresetInfo[] {
  const parsed = JSON.parse(buf.toString('utf8')) as {
    armor?: { presets?: Array<{ name?: unknown; text?: unknown }> };
  };
  const raw = parsed?.armor?.presets;
  if (!Array.isArray(raw)) return [];
  const out: BundleArmorPresetInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = String(item?.name || '').trim();
    const text = String(item?.text || '');
    if (!name || !text.trim() || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, chars: text.length });
  }
  return out;
}

/**
 * Stream a gzip-compressed tar bundle block by block with O(1) memory,
 * stopping immediately once `data/deploy-defaults.json` is parsed.
 */
export async function extractBundleArmorPresets(fullPath: string): Promise<BundleArmorPresetInfo[]> {
  if (!fullPath || !fs.existsSync(fullPath)) return [];
  return new Promise((resolve) => {
    const rs = fs.createReadStream(fullPath);
    const gz = zlib.createGunzip();

    let settled = false;
    const finish = (res: BundleArmorPresetInfo[]) => {
      if (settled) return;
      settled = true;
      rs.destroy();
      gz.destroy();
      resolve(res);
    };

    type Phase = 'header' | 'capture' | 'skip';
    let phase: Phase = 'header';
    const headerBuf = Buffer.alloc(512);
    let headerFilled = 0;
    let captureKind: 'L' | 'x' | 'defaults' = 'defaults';
    let captureTarget = 0;
    let capturePad = 0;
    let captureChunks: Buffer[] = [];
    let captureFilled = 0;
    let skipRemaining = 0;
    let nextLongName = '';
    let nextPaxPath = '';
    let zeroBlocks = 0;

    const processChunk = (chunk: Buffer) => {
      let off = 0;
      while (off < chunk.length && !settled) {
        if (phase === 'skip') {
          const take = Math.min(skipRemaining, chunk.length - off);
          off += take;
          skipRemaining -= take;
          if (skipRemaining === 0) {
            phase = 'header';
            headerFilled = 0;
          }
          continue;
        }

        if (phase === 'capture') {
          const need = captureTarget - captureFilled;
          const take = Math.min(need, chunk.length - off);
          if (take > 0) {
            captureChunks.push(Buffer.from(chunk.subarray(off, off + take)));
            off += take;
            captureFilled += take;
          }
          if (captureFilled === captureTarget) {
            const fullPayload = Buffer.concat(captureChunks);
            captureChunks = [];
            captureFilled = 0;
            if (captureKind === 'L') {
              nextLongName = fullPayload.toString('utf8').replace(/\0.*$/, '');
            } else if (captureKind === 'x') {
              const p = parsePaxPath(fullPayload);
              if (p) nextPaxPath = p;
            } else if (captureKind === 'defaults') {
              try {
                finish(parseArmorPresetsFromDefaultsJson(fullPayload));
              } catch {
                finish([]);
              }
              return;
            }
            if (capturePad > 0) {
              phase = 'skip';
              skipRemaining = capturePad;
            } else {
              phase = 'header';
              headerFilled = 0;
            }
          }
          continue;
        }

        // phase === 'header'
        const need = 512 - headerFilled;
        const take = Math.min(need, chunk.length - off);
        chunk.copy(headerBuf, headerFilled, off, off + take);
        off += take;
        headerFilled += take;

        if (headerFilled === 512) {
          headerFilled = 0;
          let allZero = true;
          for (let i = 0; i < 512; i++) {
            if (headerBuf[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            zeroBlocks++;
            if (zeroBlocks >= 2) {
              finish([]);
              return;
            }
            continue;
          }
          zeroBlocks = 0;

          const size = parseTarOctalOrBase256(headerBuf, 124, 12);
          const rawType = String.fromCharCode(headerBuf[156]);
          const typeFlag = rawType === '\0' ? '0' : rawType;
          const namePart = headerBuf.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
          const prefixPart = headerBuf.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
          const entryName =
            nextLongName || nextPaxPath || (prefixPart ? `${prefixPart}/${namePart}` : namePart);
          if (typeFlag !== 'L' && typeFlag !== 'x' && typeFlag !== 'g') {
            nextLongName = '';
            nextPaxPath = '';
          }

          const pad = (512 - (size % 512)) % 512;
          if (typeFlag === 'L' && size > 0 && size <= 65536) {
            phase = 'capture';
            captureKind = 'L';
            captureTarget = size;
            capturePad = pad;
            captureChunks = [];
            captureFilled = 0;
          } else if (typeFlag === 'x' && size > 0 && size <= 65536) {
            phase = 'capture';
            captureKind = 'x';
            captureTarget = size;
            capturePad = pad;
            captureChunks = [];
            captureFilled = 0;
          } else if (
            (typeFlag === '0' || typeFlag === '7') &&
            (entryName === 'deploy-defaults.json' || /(?:^|\/)data\/deploy-defaults\.json$/i.test(entryName)) &&
            size > 0 &&
            size <= 10 * 1024 * 1024
          ) {
            phase = 'capture';
            captureKind = 'defaults';
            captureTarget = size;
            capturePad = pad;
            captureChunks = [];
            captureFilled = 0;
          } else {
            const totalSkip = size + pad;
            if (totalSkip > 0) {
              phase = 'skip';
              skipRemaining = totalSkip;
            }
          }
        }
      }
    };

    gz.on('data', processChunk);
    gz.on('end', () => finish([]));
    gz.on('error', () => finish([]));
    rs.on('error', () => finish([]));
    rs.pipe(gz);
  });
}

export async function readBundleMetadata(
  bundlesDir: string,
  filename: string,
): Promise<{ armor_presets: BundleArmorPresetInfo[] }> {
  const safe = sanitizeBundleFilename(filename);
  const fullPath = path.join(bundlesDir, safe);
  if (!fs.existsSync(fullPath)) return { armor_presets: [] };
  const st = fs.statSync(fullPath);
  const metaPath = path.join(bundlesDir, `.meta-${safe}.json`);
  try {
    if (fs.existsSync(metaPath)) {
      const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        size_bytes?: number;
        mtime_ms?: number;
        armor_presets?: BundleArmorPresetInfo[];
      };
      if (
        cached.size_bytes === st.size &&
        typeof cached.mtime_ms === 'number' &&
        Math.abs(cached.mtime_ms - st.mtimeMs) < 1 &&
        Array.isArray(cached.armor_presets)
      ) {
        return { armor_presets: cached.armor_presets };
      }
    }
  } catch {
    // recompute cache
  }

  const presets = await extractBundleArmorPresets(fullPath);
  try {
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ size_bytes: st.size, mtime_ms: st.mtimeMs, armor_presets: presets }, null, 2),
      'utf8',
    );
  } catch {
    // non-fatal cache write error
  }
  return { armor_presets: presets };
}

export async function listLocalBundlesWithMetadata(bundlesDir: string): Promise<LocalBundleInfo[]> {
  const items = listLocalBundles(bundlesDir);
  return Promise.all(
    items.map(async (item) => {
      const meta = await readBundleMetadata(bundlesDir, item.filename).catch(() => ({ armor_presets: [] }));
      return { ...item, armor_presets: meta.armor_presets };
    }),
  );
}

export function resolveBundlePath(
  bundlesDir: string,
  requestedFile?: string,
  fallbackFile?: string,
): { filename: string; fullPath: string; version: string; size_bytes: number } {
  const reqTrimmed = (requestedFile || '').trim();
  if (reqTrimmed) {
    const safe = sanitizeBundleFilename(reqTrimmed);
    const fullPath = path.join(bundlesDir, safe);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`指定的离线部署包不存在: ${safe}`);
    }
    const st = fs.statSync(fullPath);
    return {
      filename: safe,
      fullPath,
      version: inferVersionFromBundleFilename(safe),
      size_bytes: st.size,
    };
  }

  const fbTrimmed = (fallbackFile || '').trim();
  if (fbTrimmed) {
    try {
      const safe = sanitizeBundleFilename(fbTrimmed);
      const fullPath = path.join(bundlesDir, safe);
      if (fs.existsSync(fullPath)) {
        const st = fs.statSync(fullPath);
        return {
          filename: safe,
          fullPath,
          version: inferVersionFromBundleFilename(safe),
          size_bytes: st.size,
        };
      }
    } catch {
      // fall through to newest available bundle
    }
  }

  const available = listLocalBundles(bundlesDir);
  if (available.length === 0) {
    throw new Error(`未找到可用本地离线部署包，请先在「批量部署」页上传 ARTEX-*.tar.gz（存放目录: ${bundlesDir}）`);
  }
  const picked = available[0];
  return {
    filename: picked.filename,
    fullPath: path.join(bundlesDir, picked.filename),
    version: picked.version,
    size_bytes: picked.size_bytes,
  };
}

function deployStepsTemplate(): JobStepState[] {
  return [
    { key: 'preflight', label: '环境预检', status: 'pending' },
    { key: 'docker', label: 'Docker 检查/安装', status: 'pending' },
    { key: 'distribute', label: '分发编排/代码', status: 'pending' },
    { key: 'configure', label: '配置密钥与 .env', status: 'pending' },
    { key: 'start', label: '拉取/构建并启动', status: 'pending' },
    { key: 'setup_init', label: '自动完成 Setup', status: 'pending' },
    { key: 'post_config', label: '下发 LLM/Skills', status: 'pending' },
  ];
}

function singleStepTemplate(key: string, label: string): JobStepState[] {
  return [{ key, label, status: 'pending' }];
}

export class FleetOrchestrator {
  private readonly db: FleetDB;
  private readonly config: FleetConfig;
  private readonly tunnels: TunnelManager;
  private readonly artexClient: ArtexClient;
  private readonly assetHub?: AssetHubSyncService;
  private readonly emitter = new EventEmitter();
  private readonly inFlightFileNodes = new Set<string>();
  private readonly lastNodeDispatchMs = new Map<string, number>();
  private readonly lastNodeTopDispatchMs = new Map<string, number>();
  private dispatchFairCursor = 0;
  private dispatchMonoMs = 0;
  private fileBatchQueue: Promise<unknown> = Promise.resolve();
  private autoWatchRunning = false;
  private readonly recentDispatchedTasks = new Map<string, { taskId: string; expiresAt: number }>();
  private recentDispatchGuardTtlMs = 15_000;
  private readonly pendingSnapshots = new Map<string, symbol>();
  private lastPendingScopesCache: PendingScopeItem[] = [];
  private lastPendingScopesAt = 0;
  private readonly pendingScopeNotifyJobs = new Map<
    string,
    {
      nodeId: string;
      taskId: string;
      taskName: string;
      values: Set<string>;
      busyRetries: number;
      timer: NodeJS.Timeout | null;
    }
  >();
  private readonly recentlyNotifiedScopes = new Map<string, number>();
  private pendingScopeAutoNotifiedCount = 0;
  private lastPendingScopeNotifiedAt = '';
  private pendingScopeNotifyTiming = {
    settleMs: 4_000,
    busyRetryMs: 5_000,
    maxBusyRetries: 18,
  };
  /** Tasks inside forceCompleteTask's internal pause->resume wakeup window (suppresses false running->paused hooks). */
  private readonly forceCompleteWakeupGuards = new Map<string, number>();
  /** Force-completed tasks stranded in paused awaiting delayed/scheduler resume recovery (manual or auto-guard). */
  private readonly pendingForceCompleteResumes = new Map<string, ForceCompletePendingResume>();
  /** Nodes currently executing a terminal status-hook harvest chat (e.g. running -> done credential inventory). */
  private readonly inFlightHarvestNodes = new Map<string, { taskId: string; taskName: string; untilMs: number }>();
  private harvestHookTiming = {
    pollIntervalMs: 10_000,
    maxPolls: 18,
    guardTtlMs: 4 * 60_000,
  };
  private forceCompleteTiming = {
    initialPollMs: [350, 750] as number[],
    postPauseDelayMs: 300,
    resumeRetryDelaysMs: [1500, 3000, 6000] as number[],
    postResumePollMs: [300, 600] as number[],
    delayedCheckMs: [6_000, 15_000, 30_000, 60_000, 90_000, 120_000] as number[],
  };
  private orphanIntentReconcilerForTest:
    | ((node: NodePublic, taskId: string, intentIds: string[]) => Promise<number>)
    | null = null;
  private readonly terminalDiskRescueInFlight = new Set<string>();
  private readonly terminalDiskRescuedAt = new Map<string, number>();
  private terminalDiskRescueRunnerForTest:
    | ((node: NodePublic, taskId: string, cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>)
    | null = null;
  private readonly sessionReads = new Set<Set<string>>();
  private readonly modelWrites = new Map<string, Promise<unknown>>();
  private afterCredentialCollectHook?: (nodeIds?: string[]) => void;
  private taskCleanup?: TaskCleanupManager;
  private multiNodeDispatchStaggerMs =
    process.execArgv.includes('--test') || process.argv.some((a) => a.includes('.test.')) ? 0 : 60_000;

  setMultiNodeDispatchStaggerMs(ms: number): void {
    this.multiNodeDispatchStaggerMs = Math.max(0, Math.floor(ms));
  }

  setTaskCleanup(tc: TaskCleanupManager): void {
    this.taskCleanup = tc;
  }

  private async sleepDispatchStagger(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref();
    });
  }

  private nextDispatchStampMs(): number {
    this.dispatchMonoMs = Math.max(Date.now(), this.dispatchMonoMs + 1);
    return this.dispatchMonoMs;
  }

  private recordNodeFairDispatch(nodeId: string, fileName: string, isTopSlot: boolean): void {
    const stamp = this.nextDispatchStampMs();
    this.lastNodeDispatchMs.set(nodeId, stamp);
    if (isTopSlot || isTopPriorityShardFileName(fileName)) {
      this.lastNodeTopDispatchMs.set(nodeId, stamp);
    }
    this.dispatchFairCursor = (this.dispatchFairCursor + 1) % 1_000_000;
  }

  private sortIdleStatusesFairly(idleStatuses: NodeIdleStatus[]): NodeIdleStatus[] {
    if (idleStatuses.length <= 1) return [...idleStatuses];
    const dbStats = this.db.getNodeDispatchFairnessStats();
    const nodeById = new Map(this.db.listNodes().map((n) => [n.id, n]));
    return orderIdleStatusesForFairDispatch(
      idleStatuses,
      dbStats,
      this.lastNodeDispatchMs,
      this.lastNodeTopDispatchMs,
      this.dispatchFairCursor,
      nodeById,
    );
  }

  private resolveTaskFindingsCount(nodeId: string, taskId: string, reportMd: string): number {
    const snap = this.db.listSnapshots().find((s) => s.node_id === nodeId);
    if (snap && Array.isArray(snap.findings)) {
      let matched = 0;
      for (const f of snap.findings) {
        if (!f || typeof f !== 'object') continue;
        const rec = f as Record<string, unknown>;
        const fid = String(rec.task_id ?? rec.TaskID ?? '').trim();
        if (fid === taskId) matched += 1;
      }
      if (matched > 0) return matched;
    }
    return countFindingsFromReportMarkdown(reportMd);
  }

  async cacheCompletedTaskReportQuiet(
    node: NodePublic,
    taskId: string,
    taskName: string,
    taskStatus: string,
    opts?: { onlyWhenEmpty?: boolean },
  ): Promise<void> {
    try {
      const existing = this.db.getTaskReport(node.id, taskId);
      const sameTask = isSameReportTaskName(existing?.task_name, taskName);
      if (existing?.markdown?.trim() && sameTask && (opts?.onlyWhenEmpty || existing.findings_count > 0)) {
        return;
      }
      const reportMd = await this.artexClient.getTaskReport(node, taskId);
      if (!reportMd || !reportMd.trim()) return;
      this.db.upsertTaskReport({
        node_id: node.id,
        task_id: taskId,
        node_name: node.name,
        task_name: taskName || existing?.task_name || `Task #${taskId}`,
        task_status: taskStatus || existing?.task_status || 'done',
        findings_count: this.resolveTaskFindingsCount(node.id, taskId, reportMd),
        markdown: reportMd,
        fetched_at: nowIso(),
        error: '',
      });
    } catch {
      // Non-fatal: report may not exist for minimal/early-stopped tasks
    }
  }

  setForceCompleteTimingForTest(
    patch: Partial<{
      initialPollMs: number[];
      postPauseDelayMs: number;
      resumeRetryDelaysMs: number[];
      postResumePollMs: number[];
      delayedCheckMs: number[];
    }>,
  ): void {
    this.forceCompleteTiming = { ...this.forceCompleteTiming, ...patch };
  }

  setHarvestHookTimingForTest(
    patch: Partial<{ pollIntervalMs: number; maxPolls: number; guardTtlMs: number }>,
  ): void {
    this.harvestHookTiming = { ...this.harvestHookTiming, ...patch };
  }

  setOrphanIntentReconcilerForTest(
    fn: ((node: NodePublic, taskId: string, intentIds: string[]) => Promise<number>) | null,
  ): void {
    this.orphanIntentReconcilerForTest = fn;
  }

  markForceCompleteWakeupGuard(nodeId: string, taskId: string, ttlMs = 90_000): void {
    this.forceCompleteWakeupGuards.set(`${nodeId}:${taskId}`, Date.now() + Math.max(1_000, ttlMs));
  }

  clearForceCompleteWakeupGuard(nodeId: string, taskId: string): void {
    this.forceCompleteWakeupGuards.delete(`${nodeId}:${taskId}`);
  }

  markForceCompletePendingResume(nodeId: string, taskId: string, reason: string, nowMs = Date.now()): void {
    const key = `${nodeId}:${taskId}`;
    const existing = this.pendingForceCompleteResumes.get(key);
    if (existing) {
      if (!existing.reason && reason) existing.reason = reason;
    } else {
      this.pendingForceCompleteResumes.set(key, {
        nodeId,
        taskId,
        sinceMs: nowMs,
        attempts: 0,
        reason,
      });
    }
    this.markForceCompleteWakeupGuard(nodeId, taskId, 300_000);
  }

  clearForceCompletePendingResume(nodeId: string, taskId: string): void {
    this.pendingForceCompleteResumes.delete(`${nodeId}:${taskId}`);
  }

  getForceCompletePendingResume(nodeId: string, taskId: string): ForceCompletePendingResume | undefined {
    return this.pendingForceCompleteResumes.get(`${nodeId}:${taskId}`);
  }

  hasPendingForceCompleteResumes(): boolean {
    return this.pendingForceCompleteResumes.size > 0;
  }

  private markNodeHarvestInFlight(nodeId: string, taskId: string, taskName: string): void {
    this.inFlightHarvestNodes.set(nodeId, {
      taskId,
      taskName,
      untilMs: Date.now() + Math.max(1_000, this.harvestHookTiming.guardTtlMs),
    });
  }

  private clearNodeHarvestInFlight(nodeId: string, taskId: string): void {
    const cur = this.inFlightHarvestNodes.get(nodeId);
    if (cur && cur.taskId === taskId) {
      this.inFlightHarvestNodes.delete(nodeId);
    }
  }

  private isNodeInHarvest(nodeId: string, nowMs = Date.now()): { taskId: string; taskName: string } | null {
    const entry = this.inFlightHarvestNodes.get(nodeId);
    if (!entry) return null;
    if (entry.untilMs <= nowMs) {
      this.inFlightHarvestNodes.delete(nodeId);
      return null;
    }
    return { taskId: entry.taskId, taskName: entry.taskName };
  }

  private hasActiveForceCompleteWakeupGuard(nodeId: string, nowMs = Date.now()): boolean {
    const prefix = `${nodeId}:`;
    let active = false;
    for (const [k, untilMs] of this.forceCompleteWakeupGuards.entries()) {
      if (untilMs <= nowMs) {
        this.forceCompleteWakeupGuards.delete(k);
        continue;
      }
      if (k.startsWith(prefix)) active = true;
    }
    if (!active) {
      for (const k of this.pendingForceCompleteResumes.keys()) {
        if (k.startsWith(prefix)) {
          active = true;
          break;
        }
      }
    }
    return active;
  }

  private syncTerminalTaskState(node: NodePublic, taskId: string, status: string): void {
    try {
      this.db.markSessionIndexTerminalStatus(node.id, taskId, status, nowIso());
      this.pendingSnapshots.delete(node.id);
      void this.syncClusterQuiet([node.id]).catch(() => undefined);
    } catch {
      // ignore closed db during test teardown
    }
  }

  setAfterCredentialCollectHook(fn: (nodeIds?: string[]) => void): void {
    this.afterCredentialCollectHook = fn;
  }

  setTerminalDiskRescueRunnerForTest(
    fn?:
      | ((node: NodePublic, taskId: string, cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>)
      | null,
  ): void {
    this.terminalDiskRescueRunnerForTest = fn ?? null;
  }

  constructor(
    db: FleetDB,
    config: FleetConfig,
    tunnels: TunnelManager,
    artexClient: ArtexClient,
    opts?: { assetHub?: AssetHubSyncService },
  ) {
    this.db = db;
    this.config = config;
    this.tunnels = tunnels;
    this.artexClient = artexClient;
    this.assetHub = opts?.assetHub;
    this.emitter.setMaxListeners(100);
  }

  subscribeJob(jobId: string, listener: (ev: JobStreamEvent) => void): () => void {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  private emit(jobId: string, ev: JobStreamEvent): void {
    this.emitter.emit(`job:${jobId}`, ev);
  }

  private log(jobId: string, nodeId: string, text: string): void {
    const chunk = text.endsWith('\n') ? text : `${text}\n`;
    this.db.appendJobNodeLog(jobId, nodeId, chunk);
    this.emit(jobId, { type: 'log', jobId, nodeId, chunk });
  }

  private updateStep(
    jobId: string,
    nodeId: string,
    steps: JobStepState[],
    key: string,
    status: JobStepState['status'],
    detail?: string,
  ): void {
    for (const s of steps) {
      if (s.key === key) {
        s.status = status;
        if (detail !== undefined) s.detail = detail;
      }
    }
    this.db.updateJobNode(jobId, nodeId, {
      current_step: key,
      steps,
    });
    const nodeRec = this.db.getJobNode(jobId, nodeId);
    if (nodeRec) {
      this.emit(jobId, { type: 'node', jobId, node: nodeRec });
    }
  }

  private resolveNodes(nodeIds: string[]): NodePublic[] {
    const nodes: NodePublic[] = [];
    for (const id of nodeIds) {
      const n = this.db.getNode(id);
      if (n) nodes.push(n);
    }
    return nodes;
  }

  private async runBatchJob(
    kind: JobKind,
    params: Record<string, unknown>,
    nodes: NodePublic[],
    stepsFactory: () => JobStepState[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
  ): Promise<JobRecord> {
    const job = this.db.createJob(
      kind,
      params,
      nodes.map((n) => ({
        node_id: n.id,
        node_name: n.name,
        steps: stepsFactory(),
      })),
    );

    void this.executeJobNodes(job.id, nodes, concurrency, perNodeRunner);
    return job;
  }

  private async executeJobNodes(
    jobId: string,
    nodes: NodePublic[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
  ): Promise<void> {
    await runWithConcurrency(nodes, concurrency, async (node) => {
      const existing = this.db.getJobNode(jobId, node.id);
      const steps = existing ? existing.steps : [];
      this.db.updateJobNode(jobId, node.id, {
        status: 'running',
        started_at: nowIso(),
        finished_at: '',
        error: '',
      });
      const startedRec = this.db.getJobNode(jobId, node.id);
      if (startedRec) this.emit(jobId, { type: 'node', jobId, node: startedRec });

      try {
        await perNodeRunner(jobId, node, steps);
        this.db.updateJobNode(jobId, node.id, {
          status: 'success',
          finished_at: nowIso(),
          error: '',
        });
        this.db.updateNodeRuntime(node.id, {
          last_error: '',
          last_seen_at: nowIso(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const s of steps) {
          if (s.status === 'running') s.status = 'failed';
        }
        this.log(jobId, node.id, `[ERROR] ${msg}`);
        this.db.updateJobNode(jobId, node.id, {
          status: 'failed',
          steps,
          error: msg,
          finished_at: nowIso(),
        });
        const jobKind = this.db.getJob(jobId)?.kind;
        if (!jobKind || INFRA_JOB_KINDS.has(jobKind)) {
          this.db.updateNodeRuntime(node.id, {
            status: 'error',
            last_error: msg,
          });
        } else {
          this.db.updateNodeRuntime(node.id, {
            last_error: msg,
          });
        }
      }

      const finalNodeRec = this.db.getJobNode(jobId, node.id);
      if (finalNodeRec) this.emit(jobId, { type: 'node', jobId, node: finalNodeRec });
      const updatedJob = this.db.recomputeJobStatus(jobId);
      if (updatedJob) this.emit(jobId, { type: 'job', job: updatedJob });
    });
  }

  startDeployJob(params: DeployParams): JobRecord {
    const nodes = this.resolveNodes(params.node_ids);
    if (nodes.length === 0) throw new Error('请至少选择一个有效服务器节点');
    if (params.expose_nginx_random_path) {
      for (const node of nodes) {
        validateNginxOptions({
          suffix: params.nginx_path_prefix?.trim() || 'preview',
          nginxPort: params.nginx_port,
          artexPort: params.artex_port ?? node.artex_port ?? 8787,
        });
      }
    }

    let effectiveParams: DeployParams = { ...params };
    const settings = this.db.getFleetSettings();
    const resolvedMode = effectiveParams.deploy_mode || settings.custom_deploy_mode || 'bundle';
    effectiveParams.deploy_mode = resolvedMode;
    if (resolvedMode === 'bundle') {
      const bundlesDir = this.config.bundlesDir || path.join(this.config.dataDir, 'bundles');
      const resolvedBundle = resolveBundlePath(bundlesDir, effectiveParams.bundle_file, settings.custom_bundle_file);
      effectiveParams.bundle_file = resolvedBundle.filename;
    }
    if (effectiveParams.password_mode === 'shared' && !(effectiveParams.shared_artex_password || '').trim()) {
      effectiveParams = {
        ...effectiveParams,
        shared_artex_password: generateArtexPassword(),
      };
    }

    const safeParamsForStorage = {
      ...effectiveParams,
      registry_password: effectiveParams.registry_password ? '***' : '',
      git_token: effectiveParams.git_token ? '***' : '',
      shared_artex_password: effectiveParams.shared_artex_password ? '***' : '',
      ...(effectiveParams.artex_license_code ? { artex_license_code: '***' } : {}),
    };
    const concurrency = Math.max(1, Math.min(10, effectiveParams.concurrency ?? 3));

    return this.db.getJob(
      this.createAndLaunch(
        'deploy',
        safeParamsForStorage,
        nodes,
        deployStepsTemplate,
        concurrency,
        (jobId, node, steps) => this.runDeployNode(jobId, node, steps, effectiveParams),
        {
          shared_artex_password: effectiveParams.shared_artex_password || '',
          registry_password: effectiveParams.registry_password || '',
          git_token: effectiveParams.git_token || '',
          ...(effectiveParams.artex_license_code ? { artex_license_code: effectiveParams.artex_license_code } : {}),
        },
      ).id,
    )!;
  }

  private createAndLaunch(
    kind: JobKind,
    params: Record<string, unknown>,
    nodes: NodePublic[],
    stepsFactory: () => JobStepState[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
    retrySecrets?: Record<string, string>,
  ): JobRecord {
    const job = this.db.withWriteTransaction(() => {
      const created = this.db.createJob(
        kind,
        params,
        nodes.map((n) => ({ node_id: n.id, node_name: n.name, steps: stepsFactory() })),
      );
      if (retrySecrets) this.db.saveDeployRetrySecrets(created.id, retrySecrets);
      return created;
    });
    void this.executeJobNodes(job.id, nodes, concurrency, perNodeRunner);
    return job;
  }

  private getBundlesDir(): string {
    return this.config.bundlesDir || path.join(this.config.dataDir, 'bundles');
  }

  private async uploadBundleAndRuntimeFiles(opts: {
    conn: SSHConnection;
    jobId: string;
    node: NodePublic;
    useSudo: boolean;
    sudoPassword: string;
    bundle: { filename: string; fullPath: string; version: string; size_bytes: number };
  }): Promise<string> {
    const { conn, jobId, node, useSudo, sudoPassword, bundle } = opts;
    const remoteTarball = `/opt/artex-bundles/${bundle.filename}`;
    const localSha = await sha256File(bundle.fullPath);
    const execOpts = (timeoutMs = 120000) => ({
      sudo: useSudo,
      sudoPassword,
      timeoutMs,
      onStdout: (c: string) => this.log(jobId, node.id, c),
      onStderr: (c: string) => this.log(jobId, node.id, c),
    });

    const chk = await conn
      .exec(
        `if [ -f ${shellQuote(remoteTarball)} ]; then echo "SZ=$(stat -c %s ${shellQuote(remoteTarball)}) SHA=$(sha256sum ${shellQuote(remoteTarball)} | awk '{print $1}')"; fi`,
        { sudo: useSudo, sudoPassword, timeoutMs: 60000 },
      )
      .catch(() => ({ stdout: '', stderr: '', code: 1 }));
    const remoteMatches =
      chk.stdout.includes(`SZ=${bundle.size_bytes} `) && chk.stdout.includes(`SHA=${localSha}`);

    if (remoteMatches) {
      this.log(jobId, node.id, `[distribute] 远端已缓存一致的离线包 ${bundle.filename} (${bundle.size_bytes} bytes)，跳过传输`);
    } else {
      const sizeMb = (bundle.size_bytes / 1024 / 1024).toFixed(1);
      this.log(jobId, node.id, `[distribute] 流式传输离线部署包 ${bundle.filename} (${sizeMb} MB)...`);
      let lastBucket = -1;
      await conn.uploadFile(bundle.fullPath, remoteTarball, {
        mode: 0o644,
        sudo: useSudo,
        sudoPassword,
        onProgress: (transferred, total) => {
          if (total <= 0) return;
          const pct = Math.min(100, Math.floor((transferred * 100) / total));
          const bucket = Math.floor(pct / 20);
          if (bucket > lastBucket && bucket >= 1 && bucket <= 5) {
            lastBucket = bucket;
            const txMb = (transferred / 1024 / 1024).toFixed(1);
            this.log(jobId, node.id, `[distribute] 上传进度 ${pct}% (${txMb}/${sizeMb} MB)`);
          }
        },
      });
      const vChk = await conn.execChecked(
        `SZ=$(stat -c %s ${shellQuote(remoteTarball)}) && SHA=$(sha256sum ${shellQuote(remoteTarball)} | awk '{print $1}') && [ "$SZ" = "${bundle.size_bytes}" ] && [ "$SHA" = "${localSha}" ]`,
        execOpts(60000),
      );
      void vChk;
      this.log(jobId, node.id, `[distribute] 离线包传输与 SHA-256 校验通过`);
    }

    const dockerDir = path.join(this.config.fleetRoot, 'docker');
    const dfPath = path.join(dockerDir, 'Dockerfile.artex-runtime');
    const epPath = path.join(dockerDir, 'artex-bundle-entrypoint.sh');
    if (!fs.existsSync(dfPath) || !fs.existsSync(epPath)) {
      throw new Error(`缺少运行时镜像构建文件: ${dockerDir}`);
    }
    const dfText = fs.readFileSync(dfPath, 'utf8').replace(/\r\n/g, '\n');
    const epText = fs.readFileSync(epPath, 'utf8').replace(/\r\n/g, '\n');
    await conn.writeFile('/opt/artex-runtime-build/Dockerfile.artex-runtime', dfText, {
      mode: 0o644,
      sudo: useSudo,
      sudoPassword,
    });
    await conn.writeFile('/opt/artex-runtime-build/artex-bundle-entrypoint.sh', epText, {
      mode: 0o755,
      sudo: useSudo,
      sudoPassword,
    });
    return remoteTarball;
  }

  private async unpackAndPrepareBundle(opts: {
    conn: SSHConnection;
    deployDir: string;
    remoteTarball: string;
    useSudo: boolean;
    sudoPassword: string;
    workers: number;
    armorPreset: string;
    execOpts: (timeoutMs?: number) => {
      sudo: boolean;
      sudoPassword: string;
      timeoutMs: number;
      onStdout: (c: string) => void;
      onStderr: (c: string) => void;
    };
  }): Promise<void> {
    const { conn, deployDir, remoteTarball, workers, armorPreset, execOpts } = opts;
    const workersArg = String(Math.max(1, Math.min(32, Math.round(workers || 6))));
    const presetB64 = Buffer.from((armorPreset || '').trim(), 'utf8').toString('base64');
    const unpackScript = `set -euo pipefail
mkdir -p ${shellQuote(deployDir + '/data')} ${shellQuote(deployDir + '/skills')} ${shellQuote(deployDir + '/keys')}
if [ -d ${shellQuote(deployDir + '/keys/jwt.key')} ]; then
  rm -rf ${shellQuote(deployDir + '/keys/jwt.key')}
fi
if [ ! -f ${shellQuote(deployDir + '/keys/jwt.key')} ]; then
  head -c 32 /dev/urandom > ${shellQuote(deployDir + '/keys/jwt.key')}
  chmod 600 ${shellQuote(deployDir + '/keys/jwt.key')}
fi
rm -rf ${shellQuote(deployDir + '/bundle.new')}
mkdir -p ${shellQuote(deployDir + '/bundle.new')}
tar -xzf ${shellQuote(remoteTarball)} -C ${shellQuote(deployDir + '/bundle.new')} --strip-components=1
rm -f ${shellQuote(deployDir + '/bundle.new/config.json')}
ARTEX_WORKERS=${shellQuote(workersArg)} ARTEX_ARMOR_PRESET_B64=${shellQuote(presetB64)} python3 - ${shellQuote(deployDir + '/bundle.new/data/deploy-defaults.json')} ${shellQuote(deployDir + '/data/deploy-defaults.json')} <<'PY'
import base64, json, os, sys
src_p, dst_p = sys.argv[1], sys.argv[2]
workers_val = os.environ.get("ARTEX_WORKERS", "6").strip() or "6"
preset_name = base64.b64decode(os.environ.get("ARTEX_ARMOR_PRESET_B64", "")).decode("utf-8").strip()
if os.path.exists(src_p):
    with open(src_p, "r", encoding="utf-8") as fh:
        d = json.load(fh)
    st = d.setdefault("settings", {})
    st["web_search_enabled"] = "false"
    st["workers"] = workers_val
    st["roe_enforcement"] = "off"
    ar = d.setdefault("armor", {})
    presets = ar.get("presets") or []
    matched = next(
        (p for p in presets if str(p.get("name") or "").strip() == preset_name and str(p.get("text") or "").strip()),
        None,
    ) if preset_name else None
    flag = "true" if matched else "false"
    st["armor_enabled"] = flag
    if matched:
        st["armor_prompt"] = str(matched.get("text") or "")
    for k in list(st.keys()):
        if k.startswith("armor.agent."):
            st[k] = flag
    ar["enabled"] = flag
    ar["active_preset"] = str(matched.get("name") or "").strip() if matched else ""
    sw = ar.setdefault("agent_switches", {})
    for k in list(sw.keys()):
        sw[k] = flag
    with open(src_p, "w", encoding="utf-8") as fh:
        json.dump(d, fh, ensure_ascii=False, indent=2)
    with open(dst_p, "w", encoding="utf-8") as fh:
        json.dump(d, fh, ensure_ascii=False, indent=2)
PY
if [ -d ${shellQuote(deployDir + '/bundle.new/skills')} ]; then
  cp -rn ${shellQuote(deployDir + '/bundle.new/skills/.')} ${shellQuote(deployDir + '/skills/')} 2>/dev/null || cp -a --update=none ${shellQuote(deployDir + '/bundle.new/skills/.')} ${shellQuote(deployDir + '/skills/')} || true
fi
chmod +x ${shellQuote(deployDir + '/bundle.new/artex')} ${shellQuote(deployDir + '/bundle.new/start.sh')} 2>/dev/null || true
if [ -d ${shellQuote(deployDir + '/bundle.new/data/tools')} ]; then
  find ${shellQuote(deployDir + '/bundle.new/data/tools')} -maxdepth 1 -type f ! -name '*.*' -exec chmod +x {} + 2>/dev/null || true
fi
rm -rf ${shellQuote(deployDir + '/bundle')}
mv ${shellQuote(deployDir + '/bundle.new')} ${shellQuote(deployDir + '/bundle')}
`;
    await conn.execChecked(unpackScript, execOpts(180000));
  }

  private async ensurePostBootPgHygiene(opts: {
    conn: SSHConnection;
    deployDir: string;
    cArgs: string;
    node: NodePublic;
    jobId: string;
    useSudo: boolean;
    sudoPassword: string;
    workers: number;
    armorPreset: string;
  }): Promise<void> {
    const { conn, deployDir, cArgs, node, jobId, useSudo, sudoPassword, workers, armorPreset } = opts;
    const safeWorkers = Math.max(1, Math.min(32, Math.round(workers || 6)));
    const presetB64 = Buffer.from((armorPreset || '').trim(), 'utf8').toString('base64');
    try {
      const pgScript = `set -euo pipefail
cd ${shellQuote(deployDir)}
for i in $(seq 1 15); do
  if docker compose ${cArgs} exec -T postgres pg_isready -U artex -d artex >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
ARTEX_WORKERS=${shellQuote(String(safeWorkers))} ARTEX_ARMOR_PRESET_B64=${shellQuote(presetB64)} DEFAULTS_PATH=${shellQuote(deployDir + '/data/deploy-defaults.json')} python3 - <<'PY' > /tmp/.fleet-pg-hygiene.sql
import base64, json, os

workers_val = os.environ.get("ARTEX_WORKERS", "6").strip() or "6"
preset_name = base64.b64decode(os.environ.get("ARTEX_ARMOR_PRESET_B64", "")).decode("utf-8").strip()
defaults_path = os.environ.get("DEFAULTS_PATH", "")

def q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"

lines = [
    "INSERT INTO settings (key, value, updated_at) VALUES",
    f"  ('web_search_enabled', 'false', now()),",
    f"  ('workers', {q(workers_val)}, now()),",
    "  ('roe_enforcement', 'off', now())",
    "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();",
]

presets = []
agent_keys = []
if defaults_path and os.path.exists(defaults_path):
    with open(defaults_path, "r", encoding="utf-8") as fh:
        d = json.load(fh)
    ar = d.get("armor") or {}
    presets = ar.get("presets") or []
    agent_keys = list((ar.get("agent_switches") or {}).keys())
    for p in presets:
        pname = str(p.get("name") or "").strip()
        ptext = str(p.get("text") or "").strip()
        if pname and ptext:
            lines.append(
                f"INSERT INTO armor_presets (name, text) SELECT {q(pname)}, {q(ptext)} WHERE NOT EXISTS (SELECT 1 FROM armor_presets WHERE name = {q(pname)});"
            )

matched = next(
    (p for p in presets if str(p.get("name") or "").strip() == preset_name and str(p.get("text") or "").strip()),
    None,
) if preset_name else None

if matched:
    mname = str(matched.get("name") or "").strip()
    mtext = str(matched.get("text") or "")
    lines.append("INSERT INTO settings (key, value, updated_at) VALUES ('armor_enabled', 'true', now()) ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = now();")
    lines.append(f"INSERT INTO settings (key, value, updated_at) VALUES ('armor_prompt', {q(mtext)}, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();")
    lines.append(f"INSERT INTO settings (key, value, updated_at) SELECT 'armor_preset_active', COALESCE((SELECT id::text FROM armor_presets WHERE name = {q(mname)} ORDER BY id LIMIT 1), ''), now() ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();")
    lines.append("UPDATE settings SET value = 'true', updated_at = now() WHERE key LIKE 'armor.agent.%';")
    for ak in agent_keys:
        k = f"armor.agent.{ak}"
        lines.append(f"INSERT INTO settings (key, value, updated_at) VALUES ({q(k)}, 'true', now()) ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = now();")
else:
    lines.append("INSERT INTO settings (key, value, updated_at) VALUES ('armor_enabled', 'false', now()), ('armor_preset_active', '', now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();")
    lines.append("UPDATE settings SET value = 'false', updated_at = now() WHERE key LIKE 'armor.agent.%';")

print("\n".join(lines))
PY
docker compose ${cArgs} exec -T postgres psql -U artex -d artex -v ON_ERROR_STOP=1 < /tmp/.fleet-pg-hygiene.sql
rm -f /tmp/.fleet-pg-hygiene.sql
BROWSER_ARGS="$(docker compose ${cArgs} exec -T postgres psql -U artex -d artex -tAc "SELECT args::text FROM mcp_servers WHERE name='browser'" 2>/dev/null || true)"
if [ -n "$BROWSER_ARGS" ] && ! printf '%s' "$BROWSER_ARGS" | grep -q 'executable-path'; then
  docker compose ${cArgs} exec -T postgres psql -U artex -d artex -v ON_ERROR_STOP=1 -c \
    "UPDATE mcp_servers SET args = jsonb_build_array('@playwright/mcp','--headless','--executable-path','/usr/bin/chromium','--config','/app/data/browser-mcp-proxy.json') WHERE name='browser';"
  echo "BROWSER_MCP_UPDATED=1"
fi
`;
      const res = await conn.execChecked(pgScript, { sudo: useSudo, sudoPassword, timeoutMs: 60000 });
      if (res.stdout.includes('BROWSER_MCP_UPDATED=1')) {
        await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} restart artex`, {
          sudo: useSudo,
          sudoPassword,
          timeoutMs: 90000,
        });
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          if (await this.artexClient.health(this.db.getNode(node.id)!)) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      this.log(
        jobId,
        node.id,
        `[post] 已同步 0.4.x 运行参数基线 (web_search=off, workers=${safeWorkers}, 破甲=${armorPreset || '不启用'}, chromium MCP)`,
      );
    } catch (err) {
      this.log(
        jobId,
        node.id,
        `[warn] PG 基线参数微调跳过: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async runDeployNode(
    jobId: string,
    initialNode: NodePublic,
    steps: JobStepState[],
    params: DeployParams,
  ): Promise<void> {
    const secrets = this.db.getNodeSecrets(initialNode.id);
    if (!secrets) throw new Error('节点凭据读取失败');

    const fleetSettings = this.db.getFleetSettings();
    const customSecrets = this.db.getFleetCustomSourceSecrets();
    const deployDir = (params.deploy_dir || initialNode.deploy_dir || '/opt/artex').trim();
    const bindAddr = (params.artex_bind_addr || initialNode.artex_bind_addr || '127.0.0.1').trim();
    const artexPort = params.artex_port ?? initialNode.artex_port ?? 8787;
    const proxyPort = params.artex_proxy_port ?? 8788;
    const deployMode = params.deploy_mode || fleetSettings.custom_deploy_mode || initialNode.deploy_mode || 'bundle';
    const rawImageTag = (params.image_tag || fleetSettings.custom_image_tag || '').trim();
    const gitRepo = (params.git_repo || fleetSettings.custom_git_repo || this.config.defaultGitRepo).trim();
    const isHinlnRepo = /hinln\/artex/i.test(gitRepo);
    const deployArch: DeployArch =
      deployMode === 'bundle'
        ? 'v03_lite'
        : params.deploy_arch
          ? resolveDeployArch(params.deploy_arch, rawImageTag)
          : isV03VersionTag(rawImageTag)
            ? 'v03_lite'
            : deployMode === 'source' && isHinlnRepo
              ? 'v03_lite'
              : resolveDeployArch(initialNode.deploy_arch || fleetSettings.custom_deploy_arch, rawImageTag);
    const imagePrefix = (params.image_prefix || fleetSettings.custom_image_prefix || this.config.defaultImagePrefix).trim();
    let imageTag = rawImageTag || (deployArch === 'v03_lite' && !isHinlnRepo && deployMode === 'image' ? 'v0.3.15' : 'latest');
    const registryUser = (params.registry_user ?? fleetSettings.custom_registry_user ?? '').trim();
    const registryPassword = params.registry_password || customSecrets.registry_password || '';
    const gitBranch = (
      params.git_branch ||
      fleetSettings.custom_git_branch ||
      (deployArch === 'v03_lite' && !isHinlnRepo ? 'hinln-v0.3.15' : this.config.defaultGitBranch)
    ).trim();
    const gitToken = params.git_token || customSecrets.git_token || '';
    const runtimeImage = (params.runtime_image || 'artex-fleet-runtime:v1').trim() || 'artex-fleet-runtime:v1';
    const licenseCode = (params.artex_license_code || customSecrets.artex_license_code || '').trim();
    const resources = resolveDeployResources({
      resource_profile: params.resource_profile || fleetSettings.custom_resource_profile || '4c8g',
      artex_mem_mb: params.artex_mem_mb,
      postgres_mem_mb: params.postgres_mem_mb,
      artex_workers: params.artex_workers,
    });
    const armorPreset = (params.armor_preset || '').trim();
    const resolvedBundle =
      deployMode === 'bundle'
        ? resolveBundlePath(this.getBundlesDir(), params.bundle_file, fleetSettings.custom_bundle_file)
        : null;
    if (resolvedBundle) {
      imageTag = `v${resolvedBundle.version.replace(/^v/i, '')}`;
    }
    const useSudo = Boolean(initialNode.use_sudo && initialNode.ssh_user !== 'root');

    this.db.updateNodeRuntime(initialNode.id, {
      status: 'deploying',
      deploy_dir: deployDir,
      deploy_mode: deployMode,
      deploy_arch: deployArch,
      artex_bind_addr: bindAddr,
      artex_port: artexPort,
      last_error: '',
    });

    const node = this.db.getNode(initialNode.id)!;
    this.log(
      jobId,
      node.id,
      `==> 开始部署 ${node.name} (${node.host}:${node.ssh_port}) · 模式=${deployMode} · 架构=${deployArch} · 规格=${resources.profile} (ARTEX=${resources.unlimitedMemory ? '不限' : resources.artexMemLimit}, PG=${resources.unlimitedMemory ? '不限' : resources.postgresMemLimit}, workers=${resources.workers}) · 破甲=${armorPreset || '不启用'}`,
    );
    if (deployArch === 'v03_lite' && deployMode === 'image' && imageTag === 'latest' && !/autumn27\/artex/i.test(imagePrefix)) {
      this.log(jobId, node.id, '[warn] 当前选择 v03_lite 架构但镜像 Tag 为 latest，请确认远端 :latest 非 v0.7 沙箱镜像');
    }

    const conn = await SSHConnection.connect(node, secrets);
    const execOpts = (timeoutMs = 300000) => ({
      sudo: useSudo,
      sudoPassword: secrets.sudo_password,
      timeoutMs,
      onStdout: (c: string) => this.log(jobId, node.id, c),
      onStderr: (c: string) => this.log(jobId, node.id, c),
    });

    try {
      // 1. Preflight
      this.updateStep(jobId, node.id, steps, 'preflight', 'running');
      let pre = await runPreflight(conn, node, secrets);
      this.db.updateNodeRuntime(node.id, {
        os_info: pre.os_info,
        docker_info: pre.docker_info,
        last_seen_at: nowIso(),
      });
      this.log(
        jobId,
        node.id,
        `[preflight] OS=${pre.os_info.prettyName} Arch=${pre.os_info.arch} CPU=${pre.os_info.cpus} RAM=${pre.os_info.memTotalMb}MB DiskFree=${pre.os_info.diskFreeGb}GB SELinux=${pre.os_info.selinux}`,
      );
      if ((pre.os_info.diskFreeGb ?? 0) > 0 && (pre.os_info.diskFreeGb ?? 0) < 3) {
        this.log(jobId, node.id, `[warn] 磁盘剩余空间仅 ${pre.os_info.diskFreeGb}GB，建议预留 >= 10GB`);
      }
      this.updateStep(jobId, node.id, steps, 'preflight', 'success', `${pre.os_info.id}/${pre.os_info.arch}`);

      // 2. Docker check / install
      this.updateStep(jobId, node.id, steps, 'docker', 'running');
      if (!pre.docker_info.installed || !pre.docker_info.composeV2 || !pre.docker_info.buildx) {
        if (params.auto_install_docker === false) {
          throw new Error('目标机缺少 Docker / Compose v2 / Buildx，且未启用自动安装');
        }
        this.log(jobId, node.id, '[docker] 检测到缺少 Docker 组件，开始非交互式安装...');
        const tmpInstaller = `/tmp/.fleet-install-docker-${crypto.randomUUID()}.sh`;
        await conn.writeFile(tmpInstaller, renderDockerInstallScript(), { mode: 0o755 });
        try {
          await conn.execChecked(`bash ${shellQuote(tmpInstaller)}`, execOpts(600000));
        } finally {
          await conn.exec(`rm -f ${shellQuote(tmpInstaller)}`).catch(() => undefined);
        }
        pre = await runPreflight(conn, node, secrets);
        this.db.updateNodeRuntime(node.id, { os_info: pre.os_info, docker_info: pre.docker_info });
      } else if (!pre.docker_info.running) {
        this.log(jobId, node.id, '[docker] Docker 守护进程未运行，尝试启动...');
        await conn.execChecked(
          'if command -v systemctl >/dev/null 2>&1; then systemctl enable --now docker; else service docker start; fi',
          execOpts(60000),
        );
        pre = await runPreflight(conn, node, secrets);
      }

      if (!pre.docker_info.running || !pre.docker_info.composeV2) {
        throw new Error('Docker 守护进程或 Compose v2 仍不可用');
      }
      this.updateStep(jobId, node.id, steps, 'docker', 'success', pre.docker_info.version || 'ready');

      const selinuxEnforcing = (pre.os_info.selinux || '').toLowerCase() === 'enforcing';
      const cArgs = composeArgs(selinuxEnforcing);

      // 3. Distribute
      this.updateStep(jobId, node.id, steps, 'distribute', 'running');
      let version = resolvedBundle ? resolvedBundle.version : imageTag;
      let revision = '';
      let remoteTarball = '';

      if (deployMode === 'bundle' && resolvedBundle) {
        await conn.execChecked(`mkdir -p ${shellQuote(deployDir)}`, execOpts(15000));
        remoteTarball = await this.uploadBundleAndRuntimeFiles({
          conn,
          jobId,
          node,
          useSudo,
          sudoPassword: secrets.sudo_password,
          bundle: resolvedBundle,
        });
        await conn.writeFile(
          `${deployDir}/docker-compose.yml`,
          renderV04BundleComposeYaml({ runtimeImage, unlimitedMemory: resources.unlimitedMemory }),
          { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
        );
        if (selinuxEnforcing) {
          await conn.writeFile(`${deployDir}/docker-compose.selinux.yml`, renderSelinuxOverlayYaml('v03_lite', 'bundle'), {
            mode: 0o644,
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
        }
        this.updateStep(jobId, node.id, steps, 'distribute', 'success', `${resolvedBundle.filename} (${version})`);
      } else if (deployMode === 'image') {
        await conn.execChecked(`mkdir -p ${shellQuote(deployDir)}`, execOpts(15000));
        await conn.writeFile(
          `${deployDir}/docker-compose.yml`,
          renderImageComposeYaml({
            imagePrefix,
            imageTag,
            deployArch,
            unlimitedMemory: resources.unlimitedMemory,
          }),
          { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
        );
        if (selinuxEnforcing) {
          await conn.writeFile(`${deployDir}/docker-compose.selinux.yml`, renderSelinuxOverlayYaml(deployArch), {
            mode: 0o644,
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
        }
        if (registryUser && registryPassword) {
          const registryHost = imagePrefix.includes('/') ? imagePrefix.split('/')[0] : 'ghcr.io';
          this.log(jobId, node.id, `[distribute] 登录镜像仓库 ${registryHost}...`);
          const tmpPw = `/tmp/.fleet-reg-${crypto.randomUUID()}`;
          await conn.writeFile(tmpPw, registryPassword + '\n', { mode: 0o600 });
          try {
            await conn.execChecked(
              `cat ${shellQuote(tmpPw)} | docker login ${shellQuote(registryHost)} -u ${shellQuote(registryUser)} --password-stdin`,
              execOpts(60000),
            );
          } finally {
            await conn.exec(`rm -f ${shellQuote(tmpPw)}`).catch(() => undefined);
          }
        }
        this.updateStep(jobId, node.id, steps, 'distribute', 'success', `${imagePrefix}:${imageTag}`);
      } else {
        this.log(jobId, node.id, `[distribute] 同步源码仓库 ${gitRepo} (${gitBranch})...`);
        await conn.execChecked(
          `if ! command -v git >/dev/null 2>&1; then
             if command -v apt-get >/dev/null 2>&1; then apt-get update -y && apt-get install -y git;
             elif command -v dnf >/dev/null 2>&1; then dnf install -y git;
             elif command -v apk >/dev/null 2>&1; then apk add --no-cache git;
             else echo "git missing" >&2; exit 1; fi
           fi`,
          execOpts(120000),
        );
        const gitSyncCmd = `if [ -d ${shellQuote(deployDir + '/.git')} ]; then
             git -C ${shellQuote(deployDir)} checkout -- docker-compose.yml 2>/dev/null || true &&
             git -C ${shellQuote(deployDir)} fetch --all --prune &&
             git -C ${shellQuote(deployDir)} checkout ${shellQuote(gitBranch)} &&
             git -C ${shellQuote(deployDir)} pull --ff-only
           else
             mkdir -p ${shellQuote(path.posix.dirname(deployDir))} &&
             git clone --branch ${shellQuote(gitBranch)} ${shellQuote(gitRepo)} ${shellQuote(deployDir)}
           fi`;
        if (gitToken && gitRepo.startsWith('https://')) {
          const askPassPath = `/tmp/.fleet-git-askpass-${crypto.randomUUID()}.sh`;
          const askPassScript = [
            '#!/bin/sh',
            'case "$1" in',
            '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
            `  *) printf "%s\\n" ${shellQuote(gitToken)} ;;`,
            'esac',
            '',
          ].join('\n');
          await conn.writeFile(askPassPath, askPassScript, {
            mode: 0o700,
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
          try {
            await conn.execChecked(
              `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=${shellQuote(askPassPath)} bash -c ${shellQuote(gitSyncCmd)}`,
              execOpts(300000),
            );
          } finally {
            await conn.exec(`rm -f ${shellQuote(askPassPath)}`).catch(() => undefined);
          }
        } else {
          await conn.execChecked(gitSyncCmd, execOpts(300000));
        }
        const verRes = await conn.execChecked(
          `cd ${shellQuote(deployDir)} && echo "VER=$(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)" && echo "REV=$(git rev-parse HEAD 2>/dev/null || true)"`,
          execOpts(15000),
        );
        for (const line of verRes.stdout.split('\n')) {
          if (line.startsWith('VER=')) version = line.slice(4).trim() || version;
          if (line.startsWith('REV=')) revision = line.slice(4).trim();
        }
        this.updateStep(jobId, node.id, steps, 'distribute', 'success', version);
      }

      // 4. Configure .env & directories
      this.updateStep(jobId, node.id, steps, 'configure', 'running');
      let existingEnv: Record<string, string> = {};
      try {
        const rawEnv = await conn.readFile(`${deployDir}/.env`, {
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
        });
        existingEnv = parseDotEnvMap(rawEnv);
      } catch {
        // Fresh deploy
      }

      const postgresPassword =
        existingEnv.POSTGRES_PASSWORD ||
        secrets.postgres_password ||
        generateRandomSecret(24, 'alnum');
      const runnerToken =
        existingEnv.ARTEX_RUNNER_TOKEN ||
        secrets.runner_token ||
        generateRandomSecret(32, 'hex');

      const deployLlmIds = Array.from(
        new Set(
          [...(params.llm_template_ids ?? []), ...(params.llm_template_id ? [params.llm_template_id] : [])].filter(
            (x): x is string => typeof x === 'string' && x.trim() !== '',
          ),
        ),
      );
      const tpl = deployLlmIds[0] ? this.db.getLLMTemplate(deployLlmIds[0]) : null;
      let envContent = renderArtexEnv({
        postgresPassword,
        runnerToken,
        deployArch,
        bindAddr,
        artexPort,
        artexProxyPort: proxyPort,
        imageTag,
        version,
        revision,
        dockerSock: pre.docker_info.dockerSock,
        anthropicApiKey: tpl?.format === 'anthropic' ? tpl.api_key : undefined,
        openaiApiKey: tpl && tpl.format !== 'anthropic' ? tpl.api_key : undefined,
        llmProvider: tpl?.format,
        llmModel: tpl?.model,
        llmBaseUrl: tpl?.base_url,
        artexMemLimit: resources.artexMemLimit,
        artexMemSwapLimit: resources.artexMemSwapLimit,
        postgresMemLimit: resources.postgresMemLimit,
        postgresMemSwapLimit: resources.postgresMemSwapLimit,
        unlimitedMemory: resources.unlimitedMemory,
      });
      if (deployMode === 'bundle') {
        envContent += `ARTEX_RUNTIME_IMAGE=${runtimeImage.replace(/[\r\n]/g, '')}\n`;
      }

      if (deployMode === 'bundle') {
        await this.unpackAndPrepareBundle({
          conn,
          deployDir,
          remoteTarball,
          useSudo,
          sudoPassword: secrets.sudo_password,
          workers: resources.workers,
          armorPreset,
          execOpts,
        });
      } else {
        const mkdirCmd =
          deployArch === 'v03_lite'
            ? `mkdir -p ${shellQuote(deployDir + '/data')} ${shellQuote(deployDir + '/skills')}`
            : `mkdir -p ${shellQuote(deployDir + '/data/tasks')} ${shellQuote(deployDir + '/data/egress-audit')} ${shellQuote(deployDir + '/keys')} ${shellQuote(deployDir + '/skills')}`;
        await conn.execChecked(mkdirCmd, execOpts(15000));
      }
      await conn.writeFile(`${deployDir}/.env`, envContent, {
        mode: 0o600,
        sudo: useSudo,
        sudoPassword: secrets.sudo_password,
      });

      this.db.updateNodeRuntime(node.id, {
        postgres_password: postgresPassword,
        runner_token: runnerToken,
        artex_version: version,
      });
      this.updateStep(jobId, node.id, steps, 'configure', 'success', '.env ready');

      // 5. Pull / Build & Start
      this.updateStep(jobId, node.id, steps, 'start', 'running');
      if (deployMode === 'bundle') {
        this.log(jobId, node.id, `[start] 检查/构建运行时基础镜像 ${runtimeImage} 并启动 0.4.x 轻量栈...`);
        await conn.execChecked(
          `if ! docker image inspect ${shellQuote(runtimeImage)} >/dev/null 2>&1; then docker build -t ${shellQuote(runtimeImage)} -f /opt/artex-runtime-build/Dockerfile.artex-runtime /opt/artex-runtime-build; fi`,
          execOpts(1800000),
        );
      } else if (deployMode === 'image') {
        if (deployArch === 'v03_lite') {
          this.log(jobId, node.id, '[start] 拉取 ARTEX v0.3/v0.4 轻量单镜像 + PostgreSQL...');
          await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull`, execOpts(900000));
        } else {
          this.log(jobId, node.id, '[start] 拉取 4 个 ARTEX 镜像 + PostgreSQL...');
          await conn.execChecked(
            `cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull && docker compose ${cArgs} --profile build-only pull`,
            execOpts(900000),
          );
        }
      } else {
        if (deployArch === 'v03_lite') {
          this.log(jobId, node.id, '[start] 从 Git 源码编译 ARTEX 二进制并构建轻量单镜像...');
          const srcBuildRes = await conn.execChecked(
            `cd ${shellQuote(deployDir)} && ARCH=$([ "$(uname -m)" = "aarch64" ] && echo arm64 || echo amd64) && if [ -f ./build.sh ] && [ ! -f "dist/$ARCH/artex" ]; then chmod +x ./build.sh && ./build.sh --target "linux/$ARCH" && mkdir -p "dist/$ARCH" && [ -f "dist/artex-linux-$ARCH/artex" ] && cp "dist/artex-linux-$ARCH/artex" "dist/$ARCH/artex" || true; fi && if grep -Eq '^\\s+build:' docker-compose.yml 2>/dev/null; then docker compose ${cArgs} build artex && echo "COMPOSE_MODE=native"; else docker build --build-arg "TARGETARCH=$ARCH" -t artex-local:source . && echo "COMPOSE_MODE=local_image"; fi`,
            execOpts(1800000),
          );
          if (srcBuildRes.stdout.includes('COMPOSE_MODE=local_image')) {
            await conn.writeFile(
              `${deployDir}/docker-compose.yml`,
              renderImageComposeYaml({
                imagePrefix: 'artex-local',
                imageTag: 'source',
                deployArch: 'v03_lite',
                unlimitedMemory: resources.unlimitedMemory,
              }),
              { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
            );
            await conn.execChecked(
              `cd ${shellQuote(deployDir)} && sed -i "s|^ARTEX_IMAGE_TAG=.*|ARTEX_IMAGE_TAG=source|" .env && sed -i "s|^ARTEX_TAG=.*|ARTEX_TAG=source|" .env`,
              execOpts(15000),
            );
          }
        } else {
          this.log(jobId, node.id, '[start] 从源码构建 4 个 ARTEX 镜像...');
          await conn.execChecked(
            `cd ${shellQuote(deployDir)} && docker compose ${cArgs} build artex artex-runner && docker compose ${cArgs} --profile build-only build artex-worker artex-egress-proxy`,
            execOpts(1800000),
          );
        }
      }

      this.log(jobId, node.id, '[start] 启动服务并等待 /api/health 就绪...');
      await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} up -d`, execOpts(180000));

      const refreshedNode = this.db.getNode(node.id)!;
      const deadline = Date.now() + 120000;
      let healthy = false;
      while (Date.now() < deadline) {
        healthy = await this.artexClient.health(refreshedNode);
        if (healthy) break;
        await new Promise((r) => setTimeout(r, 2500));
      }

      if (!healthy) {
        const tail = await conn
          .exec(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} logs --no-color --tail=60 artex`, execOpts(15000))
          .catch(() => ({ stdout: '', stderr: '', code: 1 }));
        throw new Error(`ARTEX 健康检查超时 (120s)。最近日志:\n${tail.stdout.slice(-1500)}`);
      }
      if (deployMode === 'bundle') {
        await this.ensurePostBootPgHygiene({
          conn,
          deployDir,
          cArgs,
          node: refreshedNode,
          jobId,
          useSudo,
          sudoPassword: secrets.sudo_password,
          workers: resources.workers,
          armorPreset,
        });
      }
      this.updateStep(jobId, node.id, steps, 'start', 'success', 'healthy');

      // 6. Setup Init
      this.updateStep(jobId, node.id, steps, 'setup_init', 'running');
      const authStat = await this.artexClient.authStatus(refreshedNode);
      if (!authStat.initialized) {
        const chosenPassword =
          params.password_mode === 'shared' && params.shared_artex_password
            ? params.shared_artex_password
            : secrets.artex_password && secrets.artex_password.length >= 12
              ? secrets.artex_password
              : generateArtexPassword();

        if (deployArch === 'v03_lite') {
          await this.artexClient.authInit(refreshedNode, null, chosenPassword);
          this.log(jobId, node.id, '[setup] 轻量架构：已直接初始化管理员密码与 JWT（无需 Setup token）');
          this.updateStep(jobId, node.id, steps, 'setup_init', 'success', 'initialized');
        } else {
          let token: string | null = null;
          for (let attempt = 1; attempt <= 6; attempt++) {
            const logsRes = await conn.execChecked(
              `cd ${shellQuote(deployDir)} && docker compose ${cArgs} logs --no-color --tail=250 artex`,
              execOpts(20000),
            );
            token = extractSetupToken(logsRes.stdout + '\n' + logsRes.stderr);
            if (token) break;
            await new Promise((r) => setTimeout(r, 2000));
          }
          if (!token) {
            throw new Error('未能从 artex 容器日志中提取 Setup token');
          }
          await this.artexClient.authInit(refreshedNode, token, chosenPassword);
          this.log(jobId, node.id, '[setup] 已自动消费 Setup token 并初始化管理员密码与 JWT');
          this.updateStep(jobId, node.id, steps, 'setup_init', 'success', 'initialized');
        }
      } else {
        const candidatePw = secrets.artex_password ||
          (params.password_mode === 'shared' ? params.shared_artex_password : '');
        if (candidatePw) {
          try {
            await this.artexClient.authLogin(refreshedNode, candidatePw);
            this.log(jobId, node.id, '[setup] 实例已初始化，已使用保存的密码验证登录');
          } catch (loginErr) {
            this.log(
              jobId,
              node.id,
              `[warn] 实例已初始化但自动登录失败: ${loginErr instanceof Error ? loginErr.message : String(loginErr)}`,
            );
          }
        } else {
          this.db.updateNodeRuntime(node.id, { artex_initialized: true });
          this.log(jobId, node.id, '[setup] 实例已初始化（保留原有密码）');
        }
        this.updateStep(jobId, node.id, steps, 'setup_init', 'success', 'already initialized');
      }

      // 7. Post config (License -> LLM -> Guard Auto-Allow -> Skills -> Nginx)
      this.updateStep(jobId, node.id, steps, 'post_config', 'running');
      const postDetails: string[] = [];
      if (licenseCode) {
        try {
          const latestForLic = this.db.getNode(node.id)!;
          const licRes = await this.artexClient.activateLicense(latestForLic, licenseCode);
          if (licRes.supported) {
            postDetails.push(`License:${licRes.licensee || (licRes.active ? 'active' : 'pending')}`);
            this.log(
              jobId,
              node.id,
              `[post] 授权码已自动激活 (${licRes.licensee || 'active'}${licRes.expires_at ? `, 到期 ${licRes.expires_at}` : ''})`,
            );
          }
        } catch (err) {
          this.log(
            jobId,
            node.id,
            `[warn] 授权码自动激活失败（请检查主控已存授权码是否有效）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (deployLlmIds.length > 0) {
        try {
          const latest = this.db.getNode(node.id)!;
          const existingProfiles = await this.artexClient.listLLMProfiles(latest);
          for (const tid of deployLlmIds) {
            const curTpl = this.db.getLLMTemplate(tid);
            if (!curTpl) continue;
            const matched = existingProfiles.find((p) => p.name === curTpl.name);
            await this.artexClient.saveLLMProfile(latest, curTpl, matched?.id);
            postDetails.push(`LLM:${curTpl.name}`);
            this.log(jobId, node.id, `[post] 已通过 API 下发 LLM 模板 "${curTpl.name}"`);
          }
        } catch (err) {
          this.log(
            jobId,
            node.id,
            `[warn] LLM API 下发跳过或失败（可在 LLM 模型中心重试）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (fleetSettings.intercept_auto_policy === 'allow_all') {
        try {
          const latestForGuard = this.db.getNode(node.id)!;
          const gRes = await this.artexClient.setGuardAutoAllow(latestForGuard, true, 8);
          if (gRes.supported && gRes.enabled) {
            postDetails.push('Guard:auto-allow');
            this.log(jobId, node.id, '[post] 已继承全集群默认全批准策略，自动开启子机 auto-allow (8h)');
          }
        } catch (err) {
          this.log(
            jobId,
            node.id,
            `[warn] 子机 auto-allow 自动同步跳过: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (params.sync_skills) {
        const localSkills = (params.skills_dir || this.config.defaultSkillsDir || '').trim();
        if (localSkills && fs.existsSync(localSkills)) {
          const pruned: string[] = [];
          const count = await conn.uploadDirectory(localSkills, `${deployDir}/skills`, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
            prune: true,
            onPrune: (name) => pruned.push(name),
          });
          await conn
            .exec(buildSkillVisibilitySyncCommand(), {
              sudo: useSudo,
              sudoPassword: secrets.sudo_password,
              timeoutMs: 25000,
            })
            .catch(() => undefined);
          postDetails.push(`Skills:${count} files`);
          this.log(
            jobId,
            node.id,
            `[post] 已同步 ${count} 个 Skills 文件到 ${deployDir}/skills${pruned.length > 0 ? `（清理旧技能 ${pruned.length} 项: ${pruned.join(', ')}）` : ''}`,
          );
        }
      }

      if (params.expose_nginx_random_path) {
        const { nginxPort, safeSuffix: suffix } = validateNginxOptions({
          suffix: params.nginx_path_prefix?.trim() || generateNginxRandomSuffix(14),
          nginxPort: params.nginx_port,
          artexPort,
        });
        const listenIPv6 = node.host.includes(':');
        const tmpNginx = `/tmp/.fleet-nginx-${crypto.randomUUID()}.sh`;
        await conn.writeFile(
          tmpNginx,
          renderNginxSetupScript({ suffix, artexPort, nginxPort, listenIPv6 }),
          { mode: 0o700 },
        );
        try {
          await conn.execChecked(`sh ${shellQuote(tmpNginx)}`, execOpts(180000));
        } finally {
          await conn.exec(`rm -f ${shellQuote(tmpNginx)}`).catch(() => undefined);
        }
        const hostForUrl = listenIPv6 && !node.host.startsWith('[') ? `[${node.host}]` : node.host;
        const publicUrl =
          nginxPort === 80
            ? `http://${hostForUrl}/${suffix}/`
            : `http://${hostForUrl}:${nginxPort}/${suffix}/`;
        this.db.updateNodeRuntime(node.id, { artex_url: publicUrl });
        postDetails.push(`Nginx:/${suffix}/`);
        this.log(jobId, node.id, `[post] Nginx 随机后缀公网映射已就绪: ${publicUrl}`);
        this.log(jobId, node.id, `[post] 登录用户名: ARTEX (管理员密码已加密存入 ArtexFleet Vault)`);
      }

      this.updateStep(
        jobId,
        node.id,
        steps,
        'post_config',
        'success',
        postDetails.length > 0 ? postDetails.join(', ') : 'none',
      );

      this.db.updateNodeRuntime(node.id, {
        status: 'running',
        artex_version: version,
        last_seen_at: nowIso(),
        last_error: '',
      });
      this.log(jobId, node.id, `==> 部署完成: ${node.name}`);
    } finally {
      conn.close();
    }
  }

  startPreflightJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'preflight',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('preflight', '环境探测'),
      6,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        this.updateStep(jobId, node.id, steps, 'preflight', 'running');
        if (node.access_mode === 'direct' && !node.has_ssh_password && !node.has_ssh_private_key) {
          const targetUrl = await this.artexClient.resolveBaseUrl(node);
          const probe = await probeDirectArtexUrl(targetUrl, secrets.artex_password);
          this.db.updateNodeRuntime(node.id, {
            status: probe.ok ? 'running' : 'error',
            ...(probe.version ? { artex_version: probe.version } : {}),
            artex_initialized: probe.initialized,
            last_seen_at: nowIso(),
            last_error: probe.ok ? '' : probe.error,
          });
          this.log(
            jobId,
            node.id,
            `[direct-probe] url=${probe.normalized_url || targetUrl} ok=${probe.ok} auth_ok=${probe.auth_ok} version=${probe.version || '-'} tasks=${probe.tasks_count}${probe.error ? ` err=${probe.error}` : ''}`,
          );
          if (!probe.ok) {
            throw new Error(probe.error || '直连 ARTEX 节点探测失败');
          }
          this.updateStep(jobId, node.id, steps, 'preflight', 'success', `direct · ${probe.version || 'ok'}`);
          return;
        }
        const conn = await SSHConnection.connect(node, secrets);
        try {
          const res = await runPreflight(conn, node, secrets);
          let initialized = node.artex_initialized;
          if (res.derived_status === 'running') {
            try {
              const st = await this.artexClient.authStatus(node);
              initialized = st.initialized;
            } catch {
              // ignore if health not ready
            }
          }
          this.db.updateNodeRuntime(node.id, {
            os_info: res.os_info,
            docker_info: res.docker_info,
            status: res.derived_status,
            ...(res.artex_version ? { artex_version: res.artex_version } : {}),
            artex_initialized: initialized,
            last_seen_at: nowIso(),
            last_error: '',
          });
          this.log(jobId, node.id, res.raw_output);
          this.updateStep(
            jobId,
            node.id,
            steps,
            'preflight',
            'success',
            `${res.os_info.id} · ${res.derived_status}`,
          );
        } finally {
          conn.close();
        }
      },
    );
  }

  startLifecycleJob(
    kind: 'start' | 'stop' | 'restart' | 'upgrade' | 'uninstall',
    nodeIds: string[],
    opts: { image_tag?: string; remove_volumes?: boolean; remove_files?: boolean } = {},
  ): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    const labels: Record<typeof kind, string> = {
      start: '启动 ARTEX 服务',
      stop: '停止 ARTEX 服务',
      restart: '重启 ARTEX 服务',
      upgrade: '滚动升级 ARTEX',
      uninstall: '卸载 ARTEX 实例',
    };

    return this.createAndLaunch(
      kind,
      { node_ids: nodeIds, ...opts },
      nodes,
      () => singleStepTemplate(kind, labels[kind]),
      4,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const deployDir = node.deploy_dir || '/opt/artex';

        this.updateStep(jobId, node.id, steps, kind, 'running');
        const conn = await SSHConnection.connect(node, secrets);
        const execOpts = (timeoutMs = 300000) => ({
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
          timeoutMs,
          onStdout: (c: string) => this.log(jobId, node.id, c),
          onStderr: (c: string) => this.log(jobId, node.id, c),
        });

        try {
          const pre = await runPreflight(conn, node, secrets);
          const cArgs = composeArgs((pre.os_info.selinux || '').toLowerCase() === 'enforcing');

          if (kind === 'start' || kind === 'restart') {
            const sub = kind === 'start' ? 'up -d' : 'restart';
            await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} ${sub}`, execOpts());
            const deadline = Date.now() + 90000;
            let ok = false;
            while (Date.now() < deadline) {
              ok = await this.artexClient.health(node);
              if (ok) break;
              await new Promise((r) => setTimeout(r, 2000));
            }
            if (!ok) throw new Error('服务启动后健康检查超时');
            this.db.updateNodeRuntime(node.id, { status: 'running', last_seen_at: nowIso(), last_error: '' });
          } else if (kind === 'stop') {
            this.tunnels.closeTunnel(node.id);
            await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} stop`, execOpts());
            this.db.updateNodeRuntime(node.id, { status: 'stopped', last_seen_at: nowIso(), last_error: '' });
          } else if (kind === 'upgrade') {
            const v03 = isV03LiteNode(node);
            if (opts.image_tag) {
              const requestedTag = opts.image_tag.trim();
              if (!v03 && isV03VersionTag(requestedTag)) {
                throw new Error(
                  `当前节点为 v0.7 沙箱架构，禁止直接原地升级为 ${requestedTag}（会导致 PG 数据卷不兼容）；请先备份后按 v0.3 轻量架构重新部署`,
                );
              }
              if (v03 && isV07PlusVersionTag(requestedTag)) {
                throw new Error(
                  `当前节点为 v0.3 轻量架构，禁止直接原地升级为 ${requestedTag}；请按 v0.7 沙箱架构重新部署`,
                );
              }
            }
            let newVer = node.artex_version;
            if (node.deploy_mode === 'bundle') {
              const upgradeResources = resolveDeployResources({
                resource_profile: this.db.getFleetSettings().custom_resource_profile || '4c8g',
              });
              const bundle = resolveBundlePath(
                this.getBundlesDir(),
                opts.image_tag ? `ARTEX-${opts.image_tag.replace(/^v/i, '')}-linux-x64.tar.gz` : undefined,
                this.db.getFleetSettings().custom_bundle_file,
              );
              newVer = bundle.version;
              const remoteTarball = await this.uploadBundleAndRuntimeFiles({
                conn,
                jobId,
                node,
                useSudo,
                sudoPassword: secrets.sudo_password,
                bundle,
              });
              await conn.writeFile(
                `${deployDir}/docker-compose.yml`,
                renderV04BundleComposeYaml({
                  runtimeImage: 'artex-fleet-runtime:v1',
                  unlimitedMemory: upgradeResources.unlimitedMemory,
                }),
                { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
              );
              await this.unpackAndPrepareBundle({
                conn,
                deployDir,
                remoteTarball,
                useSudo,
                sudoPassword: secrets.sudo_password,
                workers: upgradeResources.workers,
                armorPreset: '',
                execOpts,
              });
              await conn.execChecked(
                `cd ${shellQuote(deployDir)} && touch .env && sed -i "/^ARTEX_IMAGE_TAG=/d;/^ARTEX_TAG=/d;/^ARTEX_VERSION=/d" .env && printf "ARTEX_IMAGE_TAG=v%s\\nARTEX_TAG=v%s\\nARTEX_VERSION=%s\\n" ${shellQuote(newVer)} ${shellQuote(newVer)} ${shellQuote(newVer)} >> .env && if ! docker image inspect artex-fleet-runtime:v1 >/dev/null 2>&1; then docker build -t artex-fleet-runtime:v1 -f /opt/artex-runtime-build/Dockerfile.artex-runtime /opt/artex-runtime-build; fi && docker compose ${cArgs} up -d --force-recreate artex`,
                execOpts(1800000),
              );
            } else if (node.deploy_mode === 'source') {
              await conn.execChecked(`cd ${shellQuote(deployDir)} && git checkout -- docker-compose.yml 2>/dev/null || true && git pull --ff-only`, execOpts());
              const verRes = await conn.execChecked(
                `cd ${shellQuote(deployDir)} && echo "VER=$(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)" && echo "REV=$(git rev-parse HEAD 2>/dev/null || true)"`,
                execOpts(15000),
              );
              let rev = '';
              for (const line of verRes.stdout.split('\n')) {
                if (line.startsWith('VER=')) newVer = line.slice(4).trim() || newVer;
                if (line.startsWith('REV=')) rev = line.slice(4).trim();
              }
              await conn.execChecked(
                `cd ${shellQuote(deployDir)} && sed -i "s|^ARTEX_VERSION=.*|ARTEX_VERSION=${newVer}|" .env && sed -i "s|^ARTEX_REVISION=.*|ARTEX_REVISION=${rev}|" .env`,
                execOpts(15000),
              );
              if (v03) {
                const upgBuild = await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && ARCH=$([ "$(uname -m)" = "aarch64" ] && echo arm64 || echo amd64) && if [ -f ./build.sh ]; then chmod +x ./build.sh && ./build.sh --target "linux/$ARCH" && mkdir -p "dist/$ARCH" && [ -f "dist/artex-linux-$ARCH/artex" ] && cp "dist/artex-linux-$ARCH/artex" "dist/$ARCH/artex" || true; fi && if grep -Eq '^\\s+build:' docker-compose.yml 2>/dev/null; then docker compose ${cArgs} build artex && docker compose ${cArgs} up -d && echo "COMPOSE_MODE=native"; else docker build --build-arg "TARGETARCH=$ARCH" -t artex-local:source . && echo "COMPOSE_MODE=local_image"; fi`,
                  execOpts(1800000),
                );
                if (upgBuild.stdout.includes('COMPOSE_MODE=local_image')) {
                  await conn.writeFile(
                    `${deployDir}/docker-compose.yml`,
                    renderImageComposeYaml({ imagePrefix: 'artex-local', imageTag: 'source', deployArch: 'v03_lite' }),
                    { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
                  );
                  await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} up -d`, execOpts(180000));
                }
              } else {
                await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && docker compose ${cArgs} build artex artex-runner && docker compose ${cArgs} --profile build-only build artex-worker artex-egress-proxy && docker compose ${cArgs} up -d`,
                  execOpts(1800000),
                );
              }
            } else {
              if (opts.image_tag) {
                const safeTag = opts.image_tag.trim();
                newVer = safeTag;
                await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && sed -i "s|^ARTEX_IMAGE_TAG=.*|ARTEX_IMAGE_TAG=${safeTag}|" .env && sed -i "s|^ARTEX_TAG=.*|ARTEX_TAG=${safeTag}|" .env && sed -i "s|^ARTEX_VERSION=.*|ARTEX_VERSION=${safeTag}|" .env`,
                  execOpts(15000),
                );
              }
              if (v03) {
                await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull && docker compose ${cArgs} up -d`,
                  execOpts(900000),
                );
              } else {
                await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull && docker compose ${cArgs} --profile build-only pull && docker compose ${cArgs} up -d`,
                  execOpts(900000),
                );
              }
            }
            const deadline = Date.now() + 90000;
            let ok = false;
            while (Date.now() < deadline) {
              ok = await this.artexClient.health(node);
              if (ok) break;
              await new Promise((r) => setTimeout(r, 2000));
            }
            if (!ok) throw new Error('升级后健康检查超时');
            this.db.updateNodeRuntime(node.id, {
              status: 'running',
              artex_version: newVer,
              last_seen_at: nowIso(),
              last_error: '',
            });
          } else if (kind === 'uninstall') {
            this.tunnels.closeTunnel(node.id);
            const vFlag = opts.remove_volumes ? '-v' : '';
            await conn.execChecked(
              `if [ -f ${shellQuote(deployDir + '/docker-compose.yml')} ]; then cd ${shellQuote(deployDir)} && docker compose ${cArgs} down ${vFlag}; fi`,
              execOpts(180000),
            );
            if (opts.remove_files) {
              await conn.execChecked(`rm -rf ${shellQuote(deployDir)}`, execOpts(60000));
            }
            this.db.updateNodeRuntime(node.id, {
              status: 'online',
              artex_initialized: false,
              last_seen_at: nowIso(),
              last_error: '',
            });
          }

          this.updateStep(jobId, node.id, steps, kind, 'success', 'done');
        } finally {
          conn.close();
        }
      },
    );
  }

  startLLMSyncJob(nodeIds: string[], templateIds: string | string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    const ids = Array.from(
      new Set((Array.isArray(templateIds) ? templateIds : [templateIds]).map((s) => s.trim()).filter(Boolean)),
    );
    const tpls = ids
      .map((id) => this.db.getLLMTemplate(id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    if (tpls.length === 0) throw new Error('请至少选择一个有效的 LLM 模板');
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    const namesSummary = tpls.map((t) => t.name).join(', ');
    this.db.addLog({
      level: 'info',
      category: 'llm',
      title: `发起 LLM 配置同步 (${nodes.length} 台节点)`,
      detail: namesSummary,
    });
    return this.createAndLaunch(
      'sync_llm',
      { node_ids: nodeIds, template_ids: tpls.map((t) => t.id), template_names: namesSummary },
      nodes,
      () => singleStepTemplate('sync_llm', `下发 LLM (${tpls.length} 套)`),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'running');
        const profiles = await this.artexClient.listLLMProfiles(node);
        let ok = 0;
        for (const tpl of tpls) {
          const existing = profiles.find((p) => p.name === tpl.name);
          await this.artexClient.saveLLMProfile(node, tpl, existing?.id);
          ok++;
          this.log(
            jobId,
            node.id,
            `[sync_llm] 已${existing ? '更新' : '创建'} LLM Profile "${tpl.name}" (model=${tpl.model})`,
          );
        }
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'success', `${ok} synced`);
      },
    );
  }

  startSkillsSyncJob(nodeIds: string[], localSkillsDir: string): JobRecord {
    const dir = (localSkillsDir || this.config.defaultSkillsDir || '').trim();
    if (!dir || !fs.existsSync(dir)) {
      throw new Error(`本地 Skills 目录不存在: ${dir || '(未指定)'}`);
    }
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'sync_skills',
      { node_ids: nodeIds, skills_dir: dir },
      nodes,
      () => singleStepTemplate('sync_skills', 'SFTP 同步 Skills'),
      4,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const targetDir = `${node.deploy_dir || '/opt/artex'}/skills`;
        this.updateStep(jobId, node.id, steps, 'sync_skills', 'running');
        const conn = await SSHConnection.connect(node, secrets);
        try {
          const pruned: string[] = [];
          const count = await conn.uploadDirectory(dir, targetDir, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
            prune: true,
            onPrune: (name) => {
              pruned.push(name);
              this.log(jobId, node.id, `  - pruned stale skill: ${name}`);
            },
            onFile: (rel) => this.log(jobId, node.id, `  -> ${rel}`),
          });
          const pruneNote = pruned.length > 0 ? `，清理冗余 ${pruned.length} 项 (${pruned.join(', ')})` : '';
          const visRes = await conn
            .exec(buildSkillVisibilitySyncCommand(), {
              sudo: useSudo,
              sudoPassword: secrets.sudo_password,
              timeoutMs: 25000,
            })
            .catch(() => ({ code: 1, stdout: '', stderr: '' }));
          const visSynced = visRes.stdout.includes('SKILL_VISIBILITY_V2=synced');
          this.log(
            jobId,
            node.id,
            `[sync_skills] 共同步 ${count} 个文件到 ${targetDir}${pruneNote}${visSynced ? '，已同步角色可见性 v2' : ''}`,
          );
          this.updateStep(
            jobId,
            node.id,
            steps,
            'sync_skills',
            'success',
            pruned.length > 0 ? `${count} files (-${pruned.length} pruned)` : `${count} files`,
          );
        } finally {
          conn.close();
        }
      },
    );
  }

  startBackupJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'backup',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('backup', '备份 DB + data + keys'),
      3,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const deployDir = node.deploy_dir || '/opt/artex';

        this.updateStep(jobId, node.id, steps, 'backup', 'running');
        const conn = await SSHConnection.connect(node, secrets);
        const execOpts = (timeoutMs = 300000) => ({
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
          timeoutMs,
          onStdout: (c: string) => this.log(jobId, node.id, c),
          onStderr: (c: string) => this.log(jobId, node.id, c),
        });

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeName = node.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const fileName = `artex-backup-${safeName}-${stamp}.tar.gz`;
        const remoteStage = `/tmp/.fleet-bkp-${crypto.randomUUID()}`;
        const remoteArchive = `/tmp/${fileName}`;
        const localDir = path.join(this.config.backupsDir, node.id);
        const localArchive = path.join(localDir, fileName);

        try {
          const pre = await runPreflight(conn, node, secrets);
          const cArgs = composeArgs((pre.os_info.selinux || '').toLowerCase() === 'enforcing');

          this.log(jobId, node.id, '[backup] 导出 PostgreSQL 数据库...');
          await conn.execChecked(
            `mkdir -p ${shellQuote(remoteStage)} && cd ${shellQuote(deployDir)} && \
             set -a && [ -f .env ] && . ./.env; set +a && \
             docker compose ${cArgs} exec -T postgres pg_dump -U "\${POSTGRES_USER:-artex}" "\${POSTGRES_DB:-artex}" > ${shellQuote(remoteStage + '/postgres.sql')}`,
            execOpts(300000),
          );

          this.log(jobId, node.id, '[backup] 打包 postgres.sql + keys/ + data/ + skills/ + .env...');
          await conn.execChecked(
            renderBackupArchiveCommand(deployDir, remoteStage, remoteArchive),
            execOpts(300000),
          );

          const listRes = await conn.execChecked(`tar -tzf ${shellQuote(remoteArchive)}`, execOpts(30000));
          const includesKeys =
            listRes.stdout.includes('keys/secret.key') || listRes.stdout.includes('data/jwt.key');
          this.log(jobId, node.id, `[backup] 拉取备份包到本地 (includes_keys=${includesKeys})...`);

          await conn.downloadFile(remoteArchive, localArchive);
          const stat = fs.statSync(localArchive);
          const sha256 = await sha256File(localArchive);

          this.db.addBackup({
            node_id: node.id,
            node_name: node.name,
            file_path: localArchive,
            file_name: fileName,
            size_bytes: stat.size,
            sha256,
            includes_keys: includesKeys,
          });

          this.log(jobId, node.id, `[backup] 完成: ${fileName} (${stat.size} bytes, sha256=${sha256.slice(0, 12)})`);
          this.updateStep(jobId, node.id, steps, 'backup', 'success', `${Math.round(stat.size / 1024)} KB`);
        } finally {
          await conn.exec(`rm -rf ${shellQuote(remoteStage)} ${shellQuote(remoteArchive)}`, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          }).catch(() => undefined);
          conn.close();
        }
      },
    );
  }

  private async hydrateSnapshotFindingDetails(
    node: NodePublic,
    findings: Array<Record<string, unknown>>,
    prevFindings: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> {
    if (!Array.isArray(findings) || findings.length === 0) return findings;
    const prevById = new Map<string, Record<string, unknown>>();
    for (const pf of prevFindings) {
      const fid = String(pf.id ?? '').trim();
      if (fid) prevById.set(fid, pf);
    }

    const result = findings.map((f) => ({ ...f }));
    const toFetch: Array<{ idx: number; fid: string }> = [];
    for (let i = 0; i < result.length; i++) {
      const f = result[i];
      const fid = String(f.id ?? '').trim();
      if (!fid) continue;
      const hasBody = Boolean(
        (typeof f.evidence === 'string' && f.evidence.trim()) ||
          (typeof f.report === 'string' && f.report.trim()) ||
          (typeof f.description === 'string' && f.description.trim().length > 80),
      );
      if (hasBody) continue;
      const cached = prevById.get(fid);
      if (cached && cached._detail_hydrated) {
        result[i] = { ...cached, ...f, evidence: cached.evidence ?? f.evidence, report: cached.report ?? f.report, description: cached.description ?? f.description, detail: cached.detail ?? f.detail, _detail_hydrated: true };
        continue;
      }
      if (toFetch.length < 20) {
        toFetch.push({ idx: i, fid });
      }
    }

    if (toFetch.length > 0) {
      await runWithConcurrency(toFetch, 4, async ({ idx, fid }) => {
        try {
          const detail = await this.artexClient.getFindingDetail(node, fid);
          if (detail && typeof detail === 'object') {
            result[idx] = { ...result[idx], ...detail, _detail_hydrated: true };
          }
        } catch {
          // Non-fatal: some nodes/mocks may not serve individual finding detail endpoints
        }
      });
    }
    return result;
  }

  private async syncSnapshot(node: NodePublic) {
    const request = Symbol();
    this.pendingSnapshots.set(node.id, request);
    try {
      const prev = this.db.listSnapshots().find((s) => s.node_id === node.id);
      const snap = await this.artexClient.fetchClusterSnapshot(node);
      const hydratedFindings = await this.hydrateSnapshotFindingDetails(node, snap.findings, prev?.findings ?? []);
      const enrichedSnap = { ...snap, findings: hydratedFindings };
      if (this.pendingSnapshots.get(node.id) === request) {
        const latestNode = this.db.getNode(node.id) ?? node;
        const syncedAt = nowIso();
        this.db.upsertSnapshot({ ...enrichedSnap, node_id: node.id, synced_at: syncedAt, sync_error: '' });
        this.db.updateNodeRuntime(node.id, {
          status: 'running',
          last_seen_at: syncedAt,
          last_error: '',
        });
        if (latestNode.status === 'error') {
          this.db.addLog({
            level: 'info',
            category: 'node',
            node_id: node.id,
            node_name: latestNode.name,
            title: '节点同步已恢复正常',
            detail: latestNode.last_error
              ? `已从异常状态恢复（上次错误: ${latestNode.last_error}）`
              : '节点连接与快照同步已恢复',
          });
        }
        this.evaluateTaskStatusTransitions(node, enrichedSnap.tasks);
      }
      return enrichedSnap;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.pendingSnapshots.get(node.id) === request) {
        const latestNode = this.db.getNode(node.id) ?? node;
        const prev = this.db.listSnapshots().find((s) => s.node_id === node.id);
        this.db.upsertSnapshot({
          node_id: node.id,
          synced_at: nowIso(),
          stats: prev?.stats ?? {},
          tasks: prev?.tasks ?? [],
          findings: prev?.findings ?? [],
          finding_stats: prev?.finding_stats ?? {},
          pending_intercepts: [],
          token_usage: prev?.token_usage ?? {},
          llm_pool: prev?.llm_pool ?? {},
          sync_error: errMsg,
        });
        if (latestNode.status === 'running') {
          this.db.updateNodeRuntime(node.id, {
            status: 'error',
            last_error: errMsg,
          });
          this.db.addLog({
            level: 'warn',
            category: 'node',
            node_id: node.id,
            node_name: latestNode.name,
            title: '节点快照同步失败（已标记异常）',
            detail: errMsg,
          });
        } else if (latestNode.status === 'error' && latestNode.last_error !== errMsg) {
          this.db.updateNodeRuntime(node.id, {
            last_error: errMsg,
          });
        }
      }
      throw err;
    } finally {
      if (this.pendingSnapshots.get(node.id) === request) this.pendingSnapshots.delete(node.id);
    }
  }

  startClusterSyncJob(nodeIds?: string[]): JobRecord {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) throw new Error('没有已部署或已初始化的可同步节点');

    return this.createAndLaunch(
      'sync_cluster',
      { node_ids: nodes.map((n) => n.id) },
      nodes,
      () => singleStepTemplate('sync_cluster', '采集节点任务、漏洞、审批与 Token 数据'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_cluster', 'running');
        const snap = await this.syncSnapshot(node);
        this.log(
          jobId,
          node.id,
          `[sync_cluster] 同步成功: ${snap.tasks.length} 个任务, ${snap.findings.length} 条 Findings, ${snap.pending_intercepts.length} 条待审批`,
        );
        this.updateStep(
          jobId,
          node.id,
          steps,
          'sync_cluster',
          'success',
          `${snap.tasks.length} tasks / ${snap.findings.length} findings`,
        );
      },
    );
  }

  private getSyncEligibleNodes(nodeIds?: string[]): NodePublic[] {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    return allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
  }

  async syncClusterQuiet(nodeIds?: string[]): Promise<void> {
    const nodes = this.getSyncEligibleNodes(nodeIds);
    if (nodes.length === 0) return;

    await runWithConcurrency(nodes, 4, async (node) => {
      await this.syncSnapshot(node).catch(() => undefined);
    });
  }

  async syncInterceptGuardAutoAllow(
    enabled: boolean,
    opts?: { nodeIds?: string[]; hours?: number },
  ): Promise<InterceptGuardNodeSyncResult[]> {
    const nodes = this.getSyncEligibleNodes(opts?.nodeIds);
    if (nodes.length === 0) return [];
    const hours = opts?.hours ?? 8;
    const results: InterceptGuardNodeSyncResult[] = new Array(nodes.length);

    await runWithConcurrency(nodes, 4, async (node, idx) => {
      try {
        const res = await this.artexClient.setGuardAutoAllow(node, enabled, hours);
        results[idx] = {
          node_id: node.id,
          node_name: node.name,
          ok: true,
          supported: res.supported,
          enabled: res.enabled,
          expires_at: res.expires_at,
          remaining_seconds: res.remaining_seconds,
        };
      } catch (err) {
        results[idx] = {
          node_id: node.id,
          node_name: node.name,
          ok: false,
          supported: true,
          enabled: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    return results.filter(Boolean);
  }

  async drainPendingInterceptsByPolicy(
    policy: 'allow_all' | 'deny_all',
    opts?: { nodeIds?: string[]; reason?: string },
  ): Promise<{
    total_decided: number;
    by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
  }> {
    const nodes = this.getSyncEligibleNodes(opts?.nodeIds);
    if (nodes.length === 0) return { total_decided: 0, by_node: [] };
    const decision: 'allowed' | 'denied' = policy === 'allow_all' ? 'allowed' : 'denied';
    const reasonLabel = opts?.reason === 'policy_switch' ? '策略切换即时清理' : '后台 10s 巡检兜底';
    const byNode: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }> =
      new Array(nodes.length);
    let totalDecided = 0;

    await runWithConcurrency(nodes, 4, async (node, idx) => {
      try {
        const pending = await this.artexClient.listPendingIntercepts(node);
        const validItems = pending
          .map((item) => ({ item, id: Number(item.id) }))
          .filter((entry) => Number.isInteger(entry.id) && entry.id > 0);
        const ids = Array.from(new Set(validItems.map((entry) => entry.id)));
        if (ids.length === 0) {
          byNode[idx] = { node_id: node.id, node_name: node.name, decided: 0, ok: true };
          return;
        }

        await this.artexClient.batchDecideIntercepts(node, ids, decision);
        const decidedSet = new Set(ids);
        const prev = this.db.listSnapshots().find((s) => s.node_id === node.id);
        if (prev) {
          this.db.upsertSnapshot({
            ...prev,
            pending_intercepts: (prev.pending_intercepts || []).filter(
              (item) => !decidedSet.has(Number(item.id)),
            ),
          });
        }

        const tools = Array.from(
          new Set(validItems.map((entry) => String(entry.item.tool_name || '').trim()).filter(Boolean)),
        );
        const idPreview = ids.slice(0, 8).map((id) => `#${id}`).join(', ') + (ids.length > 8 ? ` 等共 ${ids.length} 条` : '');
        const toolPreview = tools.length > 0 ? ` · 工具: ${tools.slice(0, 5).join(', ')}` : '';
        this.db.addLog({
          level: 'info',
          category: 'intercept',
          node_id: node.id,
          node_name: node.name,
          title: decision === 'allowed' ? `自动批准 ${ids.length} 条拦截请求` : `自动拒绝 ${ids.length} 条拦截请求`,
          detail: `${reasonLabel} · 请求 ${idPreview}${toolPreview}`,
        });

        totalDecided += ids.length;
        byNode[idx] = { node_id: node.id, node_name: node.name, decided: ids.length, ok: true };
      } catch (err) {
        byNode[idx] = {
          node_id: node.id,
          node_name: node.name,
          decided: 0,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    return {
      total_decided: totalDecided,
      by_node: byNode.filter(Boolean),
    };
  }

  invalidatePendingScopesCache(): void {
    this.lastPendingScopesAt = 0;
  }

  getCachedPendingScopes(): PendingScopeItem[] {
    return [...this.lastPendingScopesCache];
  }

  setPendingScopeNotifyTiming(timing: Partial<{ settleMs: number; busyRetryMs: number; maxBusyRetries: number }>): void {
    this.pendingScopeNotifyTiming = {
      settleMs: timing.settleMs ?? this.pendingScopeNotifyTiming.settleMs,
      busyRetryMs: timing.busyRetryMs ?? this.pendingScopeNotifyTiming.busyRetryMs,
      maxBusyRetries: timing.maxBusyRetries ?? this.pendingScopeNotifyTiming.maxBusyRetries,
    };
  }

  getPendingScopeNotifyStats(): { auto_notified_count: number; last_notified_at: string } {
    return {
      auto_notified_count: this.pendingScopeAutoNotifiedCount,
      last_notified_at: this.lastPendingScopeNotifiedAt,
    };
  }

  clearPendingScopeNotifyTimers(): void {
    for (const job of this.pendingScopeNotifyJobs.values()) {
      if (job.timer) clearTimeout(job.timer);
    }
    this.pendingScopeNotifyJobs.clear();
  }

  schedulePendingScopeApprovedNotify(params: {
    nodeId: string;
    taskId: string;
    taskName?: string;
    values: string[];
    reason?: string;
  }): boolean {
    if (this.db.getFleetSettings().pending_scope_auto_notify_agent === false) {
      return false;
    }
    const nodeId = params.nodeId.trim();
    const taskId = params.taskId.trim();
    if (!nodeId || !taskId) return false;

    const nowMs = Date.now();
    for (const [k, exp] of this.recentlyNotifiedScopes.entries()) {
      if (nowMs - exp > PENDING_SCOPE_DEDUP_TTL_MS) {
        this.recentlyNotifiedScopes.delete(k);
      }
    }

    const freshValues = params.values
      .map((v) => v.trim())
      .filter((v) => {
        if (!v) return false;
        const dedupKey = `${nodeId}::${taskId}::${v.toLowerCase()}`;
        const prev = this.recentlyNotifiedScopes.get(dedupKey);
        return !prev || nowMs - prev > PENDING_SCOPE_DEDUP_TTL_MS;
      });

    // When manual approve-all didn't have cached values, allow empty values to still check add_task_scope
    if (params.values.length > 0 && freshValues.length === 0) {
      return false;
    }

    const jobKey = `${nodeId}::${taskId}`;
    const existing = this.pendingScopeNotifyJobs.get(jobKey);
    if (existing) {
      for (const v of freshValues) existing.values.add(v);
      if (params.taskName) existing.taskName = params.taskName;
      return true;
    }

    const job = {
      nodeId,
      taskId,
      taskName: params.taskName || `Task #${taskId}`,
      values: new Set(freshValues),
      busyRetries: 0,
      timer: null as NodeJS.Timeout | null,
    };
    this.pendingScopeNotifyJobs.set(jobKey, job);
    job.timer = setTimeout(() => {
      job.timer = null;
      void this.flushPendingScopeNotifyJob(jobKey);
    }, Math.max(0, this.pendingScopeNotifyTiming.settleMs));
    job.timer.unref?.();
    return true;
  }

  private async flushPendingScopeNotifyJob(jobKey: string): Promise<void> {
    const job = this.pendingScopeNotifyJobs.get(jobKey);
    if (!job) return;

    if (this.db.getFleetSettings().pending_scope_auto_notify_agent === false) {
      this.pendingScopeNotifyJobs.delete(jobKey);
      return;
    }

    const node = this.db.getNode(job.nodeId);
    if (!node) {
      this.pendingScopeNotifyJobs.delete(jobKey);
      return;
    }

    try {
      // Confirm task is still active (skip completed / stopped / failed tasks)
      const taskObj = await this.artexClient.getTask(node, job.taskId).catch(() => null);
      if (taskObj) {
        const st = String(taskObj.status || '').trim().toLowerCase();
        if (st && !['running', 'in_progress', 'active', 'created', 'paused'].includes(st)) {
          this.pendingScopeNotifyJobs.delete(jobKey);
          return;
        }
        if (typeof taskObj.name === 'string' && taskObj.name.trim()) {
          job.taskName = taskObj.name.trim();
        }
      }

      // Wait until Main Agent finishes its current turn (e.g. writing "请你在待授权里批准...") before waking it up
      const chatStatus = await this.artexClient.getChatStatus(node, job.taskId).catch(() => ({ running: false }));
      if (chatStatus.running) {
        if (job.busyRetries < this.pendingScopeNotifyTiming.maxBusyRetries) {
          job.busyRetries++;
          job.timer = setTimeout(() => {
            job.timer = null;
            void this.flushPendingScopeNotifyJob(jobKey);
          }, Math.max(10, this.pendingScopeNotifyTiming.busyRetryMs));
          job.timer.unref?.();
          return;
        }
        this.pendingScopeNotifyJobs.delete(jobKey);
        return;
      }

      const values = Array.from(job.values);
      const hist = await this.artexClient.getActivityHistory(node, job.taskId, 'main', 0, 40).catch(() => ({
        items: [] as Array<Record<string, unknown>>,
      }));
      let items = Array.isArray(hist.items) ? hist.items : [];
      let shouldNotify = shouldNotifyMainAgentForApprovedScopes(items, values);

      // Hydrate latest main result/text detail once if inline summary was truncated
      if (!shouldNotify && items.length > 0) {
        const sorted = [...items].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
        const newestResult = [...sorted]
          .reverse()
          .find((it) => {
            const k = String(it.kind || '').toLowerCase();
            return (k === 'result' || k === 'text') && !String(it.detail || '').trim() && Number(it.seq || 0) > 0;
          });
        if (newestResult) {
          const seq = Number(newestResult.seq);
          const fullDetail = await this.artexClient.getActivityDetail(node, job.taskId, seq).catch(() => '');
          if (fullDetail) {
            items = sorted.map((it) => (Number(it.seq) === seq ? { ...it, detail: fullDetail } : it));
            shouldNotify = shouldNotifyMainAgentForApprovedScopes(items, values);
          }
        }
      }

      if (!shouldNotify) {
        this.pendingScopeNotifyJobs.delete(jobKey);
        return;
      }

      // Remove job before awaiting long-running POST /api/chat so any new approvals arriving
      // mid-turn enqueue cleanly into a fresh job and wait via chat/status polling.
      this.pendingScopeNotifyJobs.delete(jobKey);
      const message = buildPendingScopeApprovedMessage(values);
      await this.artexClient.sendChatMessage(node, job.taskId, message);

      const nowMs = Date.now();
      for (const v of values) {
        this.recentlyNotifiedScopes.set(`${job.nodeId}::${job.taskId}::${v.toLowerCase()}`, nowMs);
      }
      this.pendingScopeAutoNotifiedCount++;
      this.lastPendingScopeNotifiedAt = nowIso();

      const sample = values.slice(0, 5).join(', ');
      const extra = values.length > 5 ? ` 等共 ${values.length} 条` : '';
      this.db.addLog({
        level: 'info',
        category: 'intercept',
        node_id: node.id,
        node_name: node.name,
        title: `扩域批准后已自动通知主 Agent 补发意图`,
        detail: `任务 #${job.taskId} (${job.taskName})${sample ? ` · 目标: ${sample}${extra}` : ''}`,
      });
    } catch (err) {
      this.pendingScopeNotifyJobs.delete(jobKey);
      this.db.addLog({
        level: 'warn',
        category: 'intercept',
        node_id: node.id,
        node_name: node.name,
        title: `扩域批准后通知主 Agent 失败`,
        detail: `任务 #${job.taskId} (${job.taskName}) · ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  async collectClusterPendingScopes(opts?: {
    nodeIds?: string[];
    forceRefresh?: boolean;
  }): Promise<PendingScopeItem[]> {
    if (
      !opts?.forceRefresh &&
      !opts?.nodeIds &&
      this.lastPendingScopesAt > 0 &&
      Date.now() - this.lastPendingScopesAt < 8_000
    ) {
      return this.getCachedPendingScopes();
    }

    const nodes = this.getSyncEligibleNodes(opts?.nodeIds);
    if (nodes.length === 0) {
      if (!opts?.nodeIds) {
        this.lastPendingScopesCache = [];
        this.lastPendingScopesAt = Date.now();
      }
      return [];
    }

    const activeStatusSet = new Set(['running', 'paused', 'in_progress', 'active']);
    const snapsByNode = new Map(this.db.listSnapshots().map((s) => [s.node_id, s]));
    const collected: PendingScopeItem[] = [];

    await runWithConcurrency(nodes, 4, async (node) => {
      const taskNameMap = new Map<string, string>();
      const snap = snapsByNode.get(node.id);
      for (const rawTask of snap?.tasks || []) {
        const tid = String((rawTask as Record<string, unknown>).id ?? '').trim();
        const st = String((rawTask as Record<string, unknown>).status ?? '').trim().toLowerCase();
        if (!tid || !activeStatusSet.has(st)) continue;
        const name = String(
          (rawTask as Record<string, unknown>).name ||
            (rawTask as Record<string, unknown>).description ||
            `Task #${tid}`,
        );
        taskNameMap.set(tid, name);
      }
      for (const s of this.db.listSessionIndex({ nodeId: node.id })) {
        const st = String(s.task_status || '').trim().toLowerCase();
        if (!s.task_id || !activeStatusSet.has(st)) continue;
        if (!taskNameMap.has(s.task_id)) {
          taskNameMap.set(s.task_id, s.task_name || `Task #${s.task_id}`);
        }
      }
      if (opts?.forceRefresh || taskNameMap.size === 0) {
        const liveTasks = await this.artexClient.listTasks(node).catch(() => []);
        for (const rawTask of liveTasks) {
          const tid = String((rawTask as Record<string, unknown>).id ?? '').trim();
          const st = String((rawTask as Record<string, unknown>).status ?? '').trim().toLowerCase();
          if (!tid || !activeStatusSet.has(st)) continue;
          const name = String(
            (rawTask as Record<string, unknown>).name ||
              (rawTask as Record<string, unknown>).description ||
              `Task #${tid}`,
          );
          taskNameMap.set(tid, name);
        }
      }

      const entries = Array.from(taskNameMap.entries());
      if (entries.length === 0) return;

      await runWithConcurrency(entries, 4, async ([taskId, taskName]) => {
        try {
          const rawItems = await this.artexClient.listTaskPendingScopes(node, taskId);
          for (const rawItem of rawItems) {
            const id = Number(rawItem.id);
            const value = String(rawItem.value ?? '').trim();
            if (!Number.isInteger(id) || id <= 0 || !value) continue;
            collected.push({
              id,
              task_id: taskId,
              kind: String(rawItem.kind || 'root_domain'),
              value,
              status: String(rawItem.status || 'pending'),
              hits: Number(rawItem.hits || 0),
              first_seen: rawItem.first_seen ? String(rawItem.first_seen) : undefined,
              last_seen: rawItem.last_seen ? String(rawItem.last_seen) : undefined,
              _node_id: node.id,
              _node_name: node.name,
              _node_host: node.host,
              _task_name: taskName,
            });
          }
        } catch {
          // non-fatal per task so other nodes/tasks still load cleanly
        }
      });
    });

    collected.sort((a, b) => {
      const nc = a._node_name.localeCompare(b._node_name);
      if (nc !== 0) return nc;
      const tc = String(a.task_id).localeCompare(String(b.task_id), undefined, { numeric: true });
      if (tc !== 0) return tc;
      const lc = String(b.last_seen || '').localeCompare(String(a.last_seen || ''));
      if (lc !== 0) return lc;
      return Number(b.hits || 0) - Number(a.hits || 0);
    });

    if (!opts?.nodeIds) {
      this.lastPendingScopesCache = collected;
      this.lastPendingScopesAt = Date.now();
    }
    return collected;
  }

  async drainPendingScopesByPolicy(
    policy: 'allow_all' | 'deny_all',
    opts?: { nodeIds?: string[]; reason?: string },
  ): Promise<{
    total_decided: number;
    by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
  }> {
    const items = await this.collectClusterPendingScopes({
      nodeIds: opts?.nodeIds,
      forceRefresh: true,
    });
    if (items.length === 0) {
      return { total_decided: 0, by_node: [] };
    }

    const groups = new Map<string, { nodeId: string; nodeName: string; taskId: string; taskName: string; items: PendingScopeItem[] }>();
    for (const it of items) {
      const tid = String(it.task_id);
      const gk = `${it._node_id}::${tid}`;
      let g = groups.get(gk);
      if (!g) {
        g = {
          nodeId: it._node_id,
          nodeName: it._node_name,
          taskId: tid,
          taskName: it._task_name || `Task #${tid}`,
          items: [],
        };
        groups.set(gk, g);
      }
      g.items.push(it);
    }

    const nodesById = new Map(this.db.listNodes().map((n) => [n.id, n]));
    const reasonLabel = opts?.reason === 'policy_switch' ? '策略切换即时处理' : '后台 10s 巡检自动处理';
    const byNodeMap = new Map<string, { node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>();
    let totalDecided = 0;

    await runWithConcurrency(Array.from(groups.values()), 4, async (g) => {
      const node = nodesById.get(g.nodeId) || this.db.getNode(g.nodeId);
      const prevEntry = byNodeMap.get(g.nodeId) || {
        node_id: g.nodeId,
        node_name: g.nodeName,
        decided: 0,
        ok: true,
      };
      if (!node) {
        byNodeMap.set(g.nodeId, { ...prevEntry, ok: false, error: '节点不存在' });
        return;
      }

      try {
        let decided = 0;
        if (policy === 'allow_all') {
          const res = await this.artexClient.approveAllTaskPendingScopes(node, g.taskId);
          decided = typeof res.approved === 'number' ? res.approved : g.items.length;
        } else {
          await runWithConcurrency(g.items, 6, async (it) => {
            await this.artexClient.decidePendingScope(node, Number(it.id), 'dismiss');
            decided++;
          });
        }

        if (decided > 0) {
          const sampleValues = g.items
            .slice(0, 5)
            .map((it) => it.value)
            .join(', ');
          const extraSuffix = g.items.length > 5 ? ` 等共 ${g.items.length} 条` : '';
          this.db.addLog({
            level: 'info',
            category: 'intercept',
            node_id: node.id,
            node_name: node.name,
            title:
              policy === 'allow_all'
                ? `自动批准 ${decided} 条待授权测试范围`
                : `自动忽略 ${decided} 条待授权测试范围`,
            detail: `${reasonLabel} · 任务 #${g.taskId} (${g.taskName}) · 目标: ${sampleValues}${extraSuffix}`,
          });
          if (policy === 'allow_all') {
            this.schedulePendingScopeApprovedNotify({
              nodeId: node.id,
              taskId: g.taskId,
              taskName: g.taskName,
              values: g.items.map((it) => it.value),
              reason: opts?.reason,
            });
          }
        }

        totalDecided += decided;
        prevEntry.decided += decided;
        byNodeMap.set(g.nodeId, prevEntry);
      } catch (err) {
        byNodeMap.set(g.nodeId, {
          ...prevEntry,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    this.invalidatePendingScopesCache();
    return {
      total_decided: totalDecided,
      by_node: Array.from(byNodeMap.values()),
    };
  }

  private readStoredAttachmentFiles(attachmentIds: string[]): Array<{ name: string; buffer: Buffer; mimeType: string }> {
    const records = this.db.listAttachmentsByIds(attachmentIds);
    const baseDir = path.resolve(this.config.attachmentsDir);
    const out: Array<{ name: string; buffer: Buffer; mimeType: string }> = [];
    for (const rec of records) {
      const resolved = path.resolve(rec.stored_path);
      if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved)) continue;
      out.push({
        name: rec.original_name,
        buffer: fs.readFileSync(resolved),
        mimeType: rec.mime_type || 'application/octet-stream',
      });
    }
    return out;
  }

  /**
   * Mirror pre-staged task attachments into the created task's workspace
   * (`POST /api/chat/upload?scope=task&id=<taskId>` -> `<workDir>/tasks/<id>/main/uploads/`),
   * which is mounted at `/workspace/main/uploads/` inside Docker-sandboxed ARTEX worker containers.
   * Non-fatal for older ARTEX nodes that only read `scope=staging` paths.
   */
  private async mirrorAttachmentsToTaskWorkspace(
    node: NodePublic,
    remoteTaskId: string,
    files: Array<{ name: string; buffer: Buffer; mimeType?: string }>,
    onWarn?: (msg: string) => void,
  ): Promise<Array<{ name: string; path: string; size: number; abs?: string }>> {
    if (!remoteTaskId || files.length === 0) return [];
    try {
      return await this.artexClient.uploadChatFiles(node, 'task', remoteTaskId, files);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onWarn) {
        onWarn(`同步任务 #${remoteTaskId} 沙箱工作区附件失败（staging 路径仍保留）: ${msg}`);
      } else {
        this.db.addLog({
          level: 'warn',
          category: 'dispatch',
          node_id: node.id,
          node_name: node.name,
          title: `任务 #${remoteTaskId} 同步沙箱工作区附件失败`,
          detail: msg,
        });
      }
      return [];
    }
  }

  startBatchDispatchJob(params: BatchDispatchParams): JobRecord {
    const rawGroups = normalizeDispatchGroups(params);
    const hydratedGroups = rawGroups.map((g) => {
      const tpl = g.template_id ? this.db.getTaskTemplate(g.template_id) : null;
      const tplAttIds = tpl?.attachments.map((a) => a.id) ?? [];
      const mergedAttIds = Array.from(new Set([...tplAttIds, ...(g.attachment_ids ?? [])]));
      const hintIds = (tpl?.linked_task_hint || '')
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const sourceTaskIds =
        g.source_task_ids && g.source_task_ids.length > 0 ? g.source_task_ids : hintIds;

      return {
        ...g,
        template_name: g.template_name || tpl?.name,
        label: g.label || tpl?.name || g.label,
        name_template: g.name_template || tpl?.name_template || '{target}',
        category: g.category !== undefined ? g.category : tpl?.category || '',
        description_template: g.description_template || tpl?.description || 'Assess target {target}',
        goal_template: g.goal_template || tpl?.goal || '',
        intercept_rules: g.intercept_rules ?? tpl?.intercept_rules ?? [],
        credentials: g.credentials ?? tpl?.credentials ?? [],
        source_task_ids: sourceTaskIds,
        attachment_ids: mergedAttIds,
        llm_template_ids:
          g.llm_template_ids && g.llm_template_ids.length > 0
            ? g.llm_template_ids
            : tpl?.llm_template_ids ?? [],
        scope_mode: g.scope_mode || tpl?.scope_mode || 'auto',
        timeout_seconds: g.timeout_seconds ?? tpl?.timeout_seconds ?? 0,
        plan_heartbeat_seconds: normalizeHeartbeatSeconds(
          g.plan_heartbeat_seconds ?? tpl?.plan_heartbeat_seconds,
        ),
        target_gate: normalizeTargetGatePair(
          g.target_gate_mode ?? tpl?.target_gate_mode,
          g.target_gate ?? tpl?.target_gate,
        ).target_gate,
        target_gate_mode: normalizeTargetGatePair(
          g.target_gate_mode ?? tpl?.target_gate_mode,
          g.target_gate ?? tpl?.target_gate,
        ).target_gate_mode,
        seed_first_intent: g.seed_first_intent ?? tpl?.seed_first_intent ?? false,
        llm_rotate: g.llm_rotate ?? tpl?.llm_rotate ?? false,
        coverage_enabled: g.coverage_enabled ?? tpl?.coverage_enabled ?? true,
      };
    });

    const activeCounts: Record<string, number> = {};
    for (const snap of this.db.listSnapshots()) {
      activeCounts[snap.node_id] = snap.tasks.filter((t) =>
        ['running', 'queued'].includes(String(t.status || '').toLowerCase()),
      ).length;
    }

    const plan = buildMultiGroupDispatchPlan(hydratedGroups, this.db.listNodes(), activeCounts);
    if (plan.totalTargets === 0) throw new Error('请至少在一个分发组中输入有效渗透目标');
    if (plan.assignments.length === 0) {
      throw new Error('没有符合条件的目标节点可执行分发');
    }

    const byNode = new Map<string, typeof plan.assignments>();
    for (const a of plan.assignments) {
      const arr = byNode.get(a.node.id) || [];
      arr.push(a);
      byNode.set(a.node.id, arr);
    }
    const targetNodes = this.resolveNodes(plan.involvedNodeIds);
    this.db.addLog({
      level: 'info',
      category: 'dispatch',
      title: `发起批量任务分发 (${hydratedGroups.length} 组 / ${plan.assignments.length} 个目标)`,
      detail: `涉及节点: ${targetNodes.map((n) => n.name).join(', ')}`,
    });

    return this.createAndLaunch(
      'dispatch',
      {
        groups_count: hydratedGroups.length,
        total_targets: plan.assignments.length,
        overlap_nodes: plan.overlapNodes.length,
      },
      targetNodes,
      () => singleStepTemplate('dispatch', '下发渗透任务与 Scope'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'dispatch', 'running');
        const list = byNode.get(node.id) || [];
        let okCount = 0;
        let failCount = 0;

        const categoryCache = new Map<string, number | null>();
        const groupAttachmentCache = new Map<number, string>();
        const groupAttachmentFilesCache = new Map<number, Array<{ name: string; buffer: Buffer; mimeType: string }>>();
        const groupProfiles = new Map<number, Promise<number[]>>();

        for (const item of list) {
          const grp = item.group;
          const t = item.target;

          if (!groupAttachmentCache.has(item.groupIndex)) {
            let block = '';
            let groupFiles: Array<{ name: string; buffer: Buffer; mimeType: string }> = [];
            const attIds = grp.attachment_ids ?? [];
            if (attIds.length > 0) {
              const files = this.readStoredAttachmentFiles(attIds);
              groupFiles = files;
              if (files.length > 0) {
                try {
                  const uploaded = await this.artexClient.uploadChatFiles(
                    node,
                    'staging',
                    `fleet-${jobId.slice(0, 8)}-g${item.groupIndex}`,
                    files,
                  );
                  block = formatAttachmentsDescriptionBlock(uploaded, { sandbox: !isV03LiteNode(node) });
                  this.log(
                    jobId,
                    node.id,
                    `[attach] 分组「${item.groupLabel}」已同步 ${uploaded.length} 个附件至节点 staging`,
                  );
                } catch (attErr) {
                  this.log(
                    jobId,
                    node.id,
                    `[warn] 分组「${item.groupLabel}」附件上传失败: ${attErr instanceof Error ? attErr.message : String(attErr)}`,
                  );
                }
              }
            }
            groupAttachmentCache.set(item.groupIndex, block);
            groupAttachmentFilesCache.set(item.groupIndex, groupFiles);
          }

          let categoryId: number | null = null;
          const catName = (grp.category || '').trim();
          if (catName) {
            if (categoryCache.has(catName)) {
              categoryId = categoryCache.get(catName) ?? null;
            } else {
              try {
                categoryId = await this.artexClient.ensureTaskCategoryId(node, catName);
              } catch (catErr) {
                this.log(
                  jobId,
                  node.id,
                  `[warn] 同步分类 "${catName}" 失败: ${catErr instanceof Error ? catErr.message : String(catErr)}`,
                );
                categoryId = null;
              }
              categoryCache.set(catName, categoryId);
            }
          }

          const fill = (tpl: string) => tpl.replace(/\{target\}/g, t.target);
          const taskName = t.name || (grp.name_template ? fill(grp.name_template) : t.target);
          const attachmentBlock = groupAttachmentCache.get(item.groupIndex) || '';
          const description = fill(grp.description_template || 'Assess target {target}') + attachmentBlock;
          const goal =
            t.goal ||
            fill(
              grp.goal_template ||
                'Perform thorough authorized security assessment on {target} and collect verified evidence.',
            );

          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (categoryId !== null) body.category_id = categoryId;
          applyNativeTaskOptions(body, grp);
          if (grp.intercept_rules && grp.intercept_rules.length > 0) {
            body.intercept_rules = grp.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
          }
          if (grp.credentials && grp.credentials.length > 0) {
            body.credentials = grp.credentials.filter((c) => c.domain.trim() && c.username.trim());
          }
          if (grp.source_task_ids && grp.source_task_ids.length > 0) {
            body.source_task_ids = grp.source_task_ids;
          }
          try {
            let profiles = groupProfiles.get(item.groupIndex);
            if (!profiles) {
              profiles = this.resolveRemoteLlmProfileIds(
                node,
                grp.llm_template_ids ?? [],
                grp.auto_sync_missing_llm !== false,
                (msg) => this.log(jobId, node.id, `[llm] ${msg}`),
              );
              groupProfiles.set(item.groupIndex, profiles);
            }
            const ids = await profiles;
            if (ids.length) body.llm_profile_ids = ids;
            await this.taskCleanup?.prepareNodeDiskBeforeDispatch(node);
            const created = await this.artexClient.createTask(node, body);
            const remoteId = String(created.id ?? '');
            const groupFiles = groupAttachmentFilesCache.get(item.groupIndex) || [];
            if (remoteId && groupFiles.length > 0) {
              const mirrored = await this.mirrorAttachmentsToTaskWorkspace(node, remoteId, groupFiles, (msg) =>
                this.log(jobId, node.id, `[warn] ${msg}`),
              );
              if (mirrored.length > 0) {
                const wsLabel = isV03LiteNode(node)
                  ? '任务工作区 (uploads/)'
                  : '沙箱工作区 (/workspace/main/uploads/)';
                this.log(
                  jobId,
                  node.id,
                  `[attach] 任务 #${remoteId} 已同步 ${mirrored.length} 个附件至${wsLabel}`,
                );
              }
            }
            const scope = inferTaskScope(t.target, grp.scope_mode || 'auto');
            if (remoteId && scope) {
              await this.artexClient
                .addTaskScope(node, remoteId, scope.kind, scope.value, 'ArtexFleet batch dispatch')
                .catch((scopeErr) => {
                  this.log(
                    jobId,
                    node.id,
                    `[warn] 任务 #${remoteId} (${t.target}) 添加 Scope (${scope.kind}:${scope.value}) 失败: ${scopeErr instanceof Error ? scopeErr.message : String(scopeErr)}`,
                  );
                });
            }
            this.db.addDispatchRecord({
              job_id: jobId,
              node_id: node.id,
              node_name: node.name,
              target: t.target,
              remote_task_id: remoteId,
              status: 'success',
              error: '',
              group_label: item.groupLabel,
              template_name: grp.template_name || '',
            });
            okCount++;
            this.log(
              jobId,
              node.id,
              `[dispatch] [${item.groupLabel}] 已创建任务 #${remoteId || '?'} -> ${t.target}${scope ? ` (scope=${scope.kind}:${scope.value})` : ''}`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.db.addDispatchRecord({
              job_id: jobId,
              node_id: node.id,
              node_name: node.name,
              target: t.target,
              remote_task_id: '',
              status: 'failed',
              error: msg,
              group_label: item.groupLabel,
              template_name: grp.template_name || '',
            });
            failCount++;
            this.log(jobId, node.id, `[dispatch] [${item.groupLabel}] 目标 ${t.target} 下发失败: ${msg}`);
          }
        }

        if (failCount > 0 && okCount === 0) {
          throw new Error(`${failCount} 个目标全部下发失败`);
        }
        this.updateStep(jobId, node.id, steps, 'dispatch', 'success', `${okCount} ok / ${failCount} fail`);
        void this.syncClusterQuiet([node.id]);
        void this.collectSessionIndex([node.id]).catch(() => undefined);
      },
    );
  }

  startTaskTemplateSyncJob(nodeIds: string[], templateIds: string[]): JobRecord {
    const allNodes = nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) throw new Error('没有已就绪的目标节点可同步模板');

    const templates =
      templateIds.length > 0
        ? templateIds.map((id) => this.db.getTaskTemplate(id)).filter((t): t is NonNullable<typeof t> => Boolean(t))
        : this.db.listTaskTemplates();
    if (templates.length === 0) throw new Error('没有可同步的任务模板');
    this.db.addLog({
      level: 'info',
      category: 'template',
      title: `同步 ${templates.length} 个任务模板至 ${nodes.length} 台节点`,
      detail: templates.map((t) => t.name).join(', '),
    });

    return this.createAndLaunch(
      'sync_task_templates',
      { node_ids: nodes.map((n) => n.id), template_ids: templates.map((t) => t.id) },
      nodes,
      () => singleStepTemplate('sync_task_templates', '同步任务模板到远端 ARTEX'),
      4,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_task_templates', 'running');
        const remoteList = await this.artexClient.listRemoteTaskTemplates(node);
        const byName = new Map(remoteList.map((r) => [r.name.trim().toLowerCase(), r]));
        let synced = 0;

        for (const tpl of templates) {
          let categoryId: number | null = null;
          if (tpl.category.trim()) {
            try {
              categoryId = await this.artexClient.ensureTaskCategoryId(node, tpl.category);
            } catch {
              categoryId = null;
            }
          }
          const existing = byName.get(tpl.name.trim().toLowerCase());
          await this.artexClient.saveRemoteTaskTemplate(
            node,
            {
              name: tpl.name,
              description: tpl.description || `Assess target {target}`,
              goal: tpl.goal,
              category_id: categoryId,
              intercept_rules: tpl.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== ''),
            },
            existing?.id,
          );
          synced++;
          this.log(
            jobId,
            node.id,
            `[sync_task_templates] ${existing ? '更新' : '创建'}远端模板「${tpl.name}」成功`,
          );
        }

        this.updateStep(jobId, node.id, steps, 'sync_task_templates', 'success', `${synced} templates`);
      },
    );
  }

  async collectSessionIndex(
    nodeIds?: string[],
    opts?: { includeCredentials?: boolean; runningOnly?: boolean },
  ): Promise<{
    collected: number;
    errors: Array<{ node_id: string; node_name: string; error: string }>;
    sessions: SessionIndexRecord[];
  }> {
    const includeCredentials = opts?.includeCredentials !== false;
    const runningOnly = Boolean(opts?.runningOnly);
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    const errors: Array<{ node_id: string; node_name: string; error: string }> = [];
    let collected = 0;

    const suspended = new Set<string>();
    this.sessionReads.add(suspended);
    await runWithConcurrency(nodes, 4, async (node) => {
      try {
        const [tasks, pendingList] = await Promise.all([
          this.artexClient.listTasks(node),
          this.artexClient.listPendingIntercepts(node).catch(() => []),
        ]);
        this.db.updateNodeRuntime(node.id, {
          status: 'running',
          last_seen_at: nowIso(),
          last_error: '',
        });
        const pendingByTask = new Set<string>();
        for (const p of pendingList) {
          if (p.task_id !== undefined && p.task_id !== null) {
            pendingByTask.add(String(p.task_id));
          }
        }

        const existingByTask = new Map(
          this.db.listSessionIndex({ nodeId: node.id }).map((s) => [s.task_id, s]),
        );
        const filteredTasks = runningOnly
          ? tasks.filter((t) => {
              const st = String(t.status || '').toLowerCase();
              return (
                st === 'running' ||
                st === 'in_progress' ||
                st === 'active' ||
                st === 'created' ||
                st === 'starting' ||
                st === 'queued' ||
                st === 'pending' ||
                Boolean(t.queued)
              );
            })
          : tasks;

        const sortedTasks = [...filteredTasks].sort((a, b) => {
          const sa = String(a.status || '').toLowerCase();
          const sb = String(b.status || '').toLowerCase();
          const ar = sa === 'running' || sa === 'created' || sa === 'starting' ? 1 : 0;
          const br = sb === 'running' || sb === 'created' || sb === 'starting' ? 1 : 0;
          if (ar !== br) return br - ar;
          return String(b.created_at || b.id || '').localeCompare(String(a.created_at || a.id || ''));
        });

        const subset = sortedTasks.slice(0, 25);
        await runWithConcurrency(subset, 3, async (task) => {
          const taskId = String(task.id ?? '');
          if (!taskId) return;
          const [mainRes, intentsRes, tokRes, latestHistRes, nodesRes, credsRes, planHistRes] = await Promise.allSettled([
            this.artexClient.listMainSessions(node, taskId),
            this.artexClient.listTaskIntents(node, taskId, 0, 100),
            this.artexClient.getTaskTokenStats(node, taskId),
            includeCredentials
              ? this.artexClient.getActivityHistory(node, taskId, 'main', 0, 120)
              : Promise.resolve({ items: [] }),
            this.artexClient.listExplorationNodes(node, taskId, 1, 15),
            includeCredentials
              ? this.artexClient.listTaskCredentials(node, taskId)
              : Promise.resolve(undefined),
            includeCredentials
              ? this.artexClient.getActivityHistory(node, taskId, 'plan', 0, 80)
              : Promise.resolve({ items: [] }),
          ]);

          const mainSessions = mainRes.status === 'fulfilled' ? mainRes.value : { sessions: [], current: 0 };
          const intents = intentsRes.status === 'fulfilled' ? intentsRes.value.items : [];
          const syncedCredentials =
            includeCredentials && credsRes.status === 'fulfilled' && Array.isArray(credsRes.value)
              ? credsRes.value
              : undefined;
          const activeWorkers = intents.filter((it) =>
            ['running', 'active', 'claimed', 'open'].includes(String(it.state || it.status || '').toLowerCase()),
          ).length;
          const failedWorkers = intents.filter((it) =>
            ['failed', 'error', 'blocked', 'exhausted'].includes(String(it.state || it.status || '').toLowerCase()),
          ).length;

          const tokTotal =
            tokRes.status === 'fulfilled'
              ? ((tokRes.value.total as Record<string, unknown> | undefined) ?? tokRes.value)
              : {};

          const histItems = latestHistRes.status === 'fulfilled' ? latestHistRes.value.items : [];
          const planItems = planHistRes.status === 'fulfilled' ? planHistRes.value.items : [];
          let latestItem = histItems.length > 0 ? histItems[histItems.length - 1] : null;
          const prevIdx = existingByTask.get(taskId);

          // Incrementally archive main + planner + active/recent worker items & hydrate lazy details for outcomes & Key pool
          let hydrated = new Map<number, string>();
          if (includeCredentials) {
            const seenSeqs = new Set<number>();
            const archiveChannelItems = async (
              channelItems: Array<Record<string, unknown>>,
              channel: { kind: 'main' | 'plan' | 'intent'; intentId?: string },
              budget: { maxText: number; maxToolResult: number },
            ): Promise<Map<number, string>> => {
              const uniqueItems = channelItems.filter((a) => {
                const seq = Number(a.seq || 0);
                if (!Number.isSafeInteger(seq) || seq <= 0 || seenSeqs.has(seq)) return false;
                seenSeqs.add(seq);
                return true;
              });
              if (uniqueItems.length === 0) return new Map();

              const seqs = uniqueItems.map((a) => Number(a.seq || 0));
              const existingMap = this.db.getArchivedDetailsMap(node.id, taskId, seqs);
              const hydratedMap = await hydrateLazyActivityDetails(
                this.artexClient,
                node,
                taskId,
                uniqueItems,
                existingMap,
                budget,
              );
              const toUpsert = uniqueItems.filter((a) => {
                const seq = Number(a.seq || 0);
                if (!existingMap.has(seq)) return true;
                return (existingMap.get(seq) || '') === '' && (hydratedMap.get(seq) || '') !== '';
              });
              if (toUpsert.length > 0) {
                const collectedTs = nowIso();
                this.db.upsertArchivedActivities(
                  toUpsert.map((a) => {
                    const seq = Number(a.seq || 0);
                    const segNum = channel.kind === 'main' ? Number(a.main_seg ?? 0) : 0;
                    const sessionKey =
                      channel.kind === 'main'
                        ? `main:${segNum}`
                        : channel.kind === 'plan'
                          ? 'plan'
                          : `intent:${channel.intentId || String(a.intent_id ?? '')}`;
                    const defaultWorker =
                      channel.kind === 'main' ? 'mainagent' : channel.kind === 'plan' ? 'planner' : 'worker';
                    const intentIdStr =
                      a.intent_id !== undefined && a.intent_id !== null && String(a.intent_id).trim() !== ''
                        ? String(a.intent_id)
                        : channel.intentId || '';
                    return {
                      node_id: node.id,
                      task_id: taskId,
                      seq,
                      node_name: node.name,
                      session_key: sessionKey,
                      intent_id: intentIdStr,
                      worker: String(a.worker || defaultWorker),
                      main_seg: segNum,
                      ts: String(a.ts || ''),
                      kind: String(a.kind || ''),
                      tool: String(a.tool || ''),
                      is_error: Boolean(a.is_error),
                      summary: String(a.summary || ''),
                      detail: hydratedMap.get(seq) || String(a.detail || ''),
                      input_tokens: Number(a.input_tokens || 0),
                      output_tokens: Number(a.output_tokens || 0),
                      cache_read_tokens: Number(a.cache_read_tokens || 0),
                      cache_write_tokens: Number(a.cache_write_tokens || 0),
                      raw_json: '{}',
                      archived_at: collectedTs,
                    };
                  }),
                );
              }
              return hydratedMap;
            };

            if (histItems.length > 0) {
              hydrated = await archiveChannelItems(histItems, { kind: 'main' }, { maxText: 24, maxToolResult: 12 });
            }
            if (planItems.length > 0) {
              await archiveChannelItems(planItems, { kind: 'plan' }, { maxText: 12, maxToolResult: 4 });
              if (!latestItem) {
                latestItem = planItems[planItems.length - 1];
              }
            }
            if (intents.length > 0) {
              const archivedIntentKeys = this.db.listArchivedIntentSessionKeys(node.id, taskId);
              const targetIntentIds = selectWorkerIntentsForCredentialSync(intents, archivedIntentKeys, 18);
              await runWithConcurrency(targetIntentIds, 4, async (iid) => {
                try {
                  const intentHist = await this.artexClient.getActivityHistory(node, taskId, `intent:${iid}`, 0, 80);
                  if (intentHist.items.length > 0) {
                    await archiveChannelItems(
                      intentHist.items,
                      { kind: 'intent', intentId: iid },
                      { maxText: 10, maxToolResult: 12 },
                    );
                    const lastW = intentHist.items[intentHist.items.length - 1];
                    if (!latestItem || (histItems.length === 0 && Number(lastW.seq || 0) > Number(latestItem.seq || 0))) {
                      latestItem = lastW;
                    }
                  }
                } catch {
                  // per-intent activity lookup errors remain non-fatal
                }
              });
            }

            // Safety net: for completed/stopped/failed/paused tasks, cache task report markdown once per (taskId, taskName) for credential extraction
            const normTaskStatus = String(task.status || '').toLowerCase();
            if (['done', 'completed', 'finished', 'failed', 'error', 'stopped', 'cancelled', 'canceled', 'paused'].includes(normTaskStatus)) {
              const resolvedTaskName = String(task.name || task.description || `Task #${taskId}`);
              await this.cacheCompletedTaskReportQuiet(
                node,
                taskId,
                resolvedTaskName,
                String(task.status || ''),
                { onlyWhenEmpty: true },
              );
            }
          }

          const milestones = nodesRes.status === 'fulfilled' ? nodesRes.value : [];
          const archivedCount = this.db.countArchivedActivities(node.id, taskId);
          if (suspended.has(`${node.id}:${taskId}`)) return;
          const lastMessage = [...histItems].reverse().find((item) =>
            ['text', 'result', 'user'].includes(String(item.kind)) &&
            (!item.worker || item.worker === 'mainagent') &&
            Number(item.main_seg ?? 0) === Number(mainSessions.current),
          );
          const text = lastMessage && lastMessage.kind !== 'user' && lastMessage.role !== 'user'
            ? String(hydrated.get(Number(lastMessage.seq)) || lastMessage.detail || lastMessage.summary || '').trim()
            : '';
          const busy = typeof task.in_flight === 'number'
            ? task.in_flight > 0
            : intentsRes.status !== 'fulfilled' || intents.some((item) =>
              ['running', 'active', 'claimed'].includes(String(item.state || item.status || '').toLowerCase()),
            );
          this.db.upsertSessionIndex({
            ...taskTiming(task),
            needs_human_decision: !busy && ['running', 'paused'].includes(String(task.status).toLowerCase()) &&
              /[？?]$|封版|收口|是否继续/u.test(text),
            node_id: node.id,
            task_id: taskId,
            node_name: node.name,
            task_name: String(task.name || task.description || `Task #${taskId}`),
            task_status: String(task.status || ''),
            goal_preview: String(task.goal || '').slice(0, 200),
            main_session_count: mainSessions.sessions.length || 1,
            current_main_seg: Number(mainSessions.current || 0),
            worker_count: intents.length,
            active_worker_count: activeWorkers,
            failed_worker_count: failedWorkers,
            input_tokens: Number(tokTotal.input_tokens || 0),
            output_tokens: Number(tokTotal.output_tokens || 0),
            cache_read_tokens: Number(tokTotal.cache_read_tokens || 0),
            cache_write_tokens: Number(tokTotal.cache_write_tokens || 0),
            last_activity_seq: latestItem ? Number(latestItem.seq || 0) : (prevIdx?.last_activity_seq ?? 0),
            last_activity_ts: String(
              latestItem?.ts || prevIdx?.last_activity_ts || task.updated_at || task.created_at || '',
            ),
            last_activity_summary: latestItem
              ? String(latestItem.summary || '').slice(0, 220)
              : (prevIdx?.last_activity_summary ?? ''),
            last_worker: latestItem ? String(latestItem.worker || '') : (prevIdx?.last_worker ?? ''),
            has_pending_intercept: pendingByTask.has(taskId),
            archived_count: archivedCount,
            ...(syncedCredentials !== undefined ? { credentials: syncedCredentials } : {}),
            milestones,
            collected_at: nowIso(),
            error: '',
          });
          this.evaluateTaskStatusTransitions(node, [task]);
          collected++;
        });
      } catch (err) {
        errors.push({
          node_id: node.id,
          node_name: node.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }).finally(() => this.sessionReads.delete(suspended));

    return { collected, errors, sessions: this.db.listSessionIndex() };
  }

  async archiveTaskSessions(
    targets: Array<{ node_id: string; task_id: string; include_workers?: boolean }>,
  ): Promise<Array<{ node_id: string; task_id: string; archived_new: number; total_archived: number; error?: string }>> {
    const results: Array<{
      node_id: string;
      task_id: string;
      archived_new: number;
      total_archived: number;
      error?: string;
    }> = [];

    const pullSession = async (node: NodePublic, taskId: string, sessionKey: string): Promise<number> => {
      let before = 0;
      let inserted = 0;
      let detailBudget = 60;
      const now = nowIso();

      while (true) {
        const page = await this.artexClient.getActivityHistory(node, taskId, sessionKey, before, 200);
        if (page.items.length === 0) break;

        // The directory collector may already have cached the newest page, leaving
        // older gaps. A high-water mark alone cannot establish archive completeness.
        const existingMap = this.db.getArchivedDetailsMap(node.id, taskId, page.items.map((a) => Number(a.seq)));
        const fresh = page.items.filter((a) => !existingMap.has(Number(a.seq)));
        if (fresh.length > 0) {
          const pageBudget = Math.min(20, detailBudget);
          const hydrated =
            pageBudget > 0
              ? await hydrateLazyActivityDetails(this.artexClient, node, taskId, fresh, existingMap, {
                  maxText: pageBudget,
                  maxToolResult: 0,
                  highSignalToolResultBudget: Math.min(12, detailBudget),
                })
              : new Map<number, string>();
          detailBudget = Math.max(0, detailBudget - hydrated.size);

          const rows: ArchivedActivityRecord[] = fresh.map((a) => {
            const seq = Number(a.seq || 0);
            return {
              node_id: node.id,
              task_id: taskId,
              seq,
              node_name: node.name,
              session_key: sessionKey === 'main' ? `main:${Number(a.main_seg ?? 0)}` : sessionKey,
              intent_id: a.intent_id !== undefined && a.intent_id !== null ? String(a.intent_id) : '',
              worker: String(a.worker || ''),
              main_seg: Number(a.main_seg ?? (sessionKey.startsWith('main:') ? sessionKey.slice(5) : 0)),
              ts: String(a.ts || ''),
              kind: String(a.kind || ''),
              tool: String(a.tool || ''),
              is_error: Boolean(a.is_error),
              summary: String(a.summary || ''),
              detail: hydrated.get(seq) || String(a.detail || ''),
              input_tokens: Number(a.input_tokens || 0),
              output_tokens: Number(a.output_tokens || 0),
              cache_read_tokens: Number(a.cache_read_tokens || 0),
              cache_write_tokens: Number(a.cache_write_tokens || 0),
              raw_json: '{}',
              archived_at: now,
            };
          });
          inserted += this.db.upsertArchivedActivities(rows);
        }

        if (!page.has_more || page.earliest_cursor <= 0 || (before > 0 && page.earliest_cursor >= before)) {
          break;
        }
        before = page.earliest_cursor;
      }
      return inserted;
    };

    await runWithConcurrency(targets, 3, async (t) => {
      const node = this.db.getNode(t.node_id);
      if (!node) {
        results.push({ node_id: t.node_id, task_id: t.task_id, archived_new: 0, total_archived: 0, error: '节点不存在' });
        return;
      }
      try {
        let added = 0;
        const mainMeta = await this.artexClient.listMainSessions(node, t.task_id).catch(() => ({
          sessions: [],
          current: 0,
        }));
        const segSeqs = [...new Set(mainMeta.sessions.map((s) => Number(s.seq)))]
          .filter((n) => Number.isSafeInteger(n) && n >= 0)
          .sort((a, b) => b - a)
          .slice(0, 20);
        if (segSeqs.length > 0) {
          for (const segNum of segSeqs) {
            added += await pullSession(node, t.task_id, `main:${segNum}`);
          }
        } else {
          added += await pullSession(node, t.task_id, 'main');
        }
        added += await pullSession(node, t.task_id, 'plan');
        if (t.include_workers) {
          const intentsRes = await this.artexClient.listTaskIntents(node, t.task_id, 0, 40).catch(() => ({ items: [] }));
          for (const intent of intentsRes.items.slice(0, 40)) {
            const iid = String(intent.id ?? '');
            if (!iid) continue;
            added += await pullSession(node, t.task_id, `intent:${iid}`).catch(() => 0);
          }
        }
        const total = this.db.countArchivedActivities(node.id, t.task_id);
        this.db.updateSessionArchivedCount(node.id, t.task_id, total);
        results.push({
          node_id: node.id,
          task_id: t.task_id,
          archived_new: added,
          total_archived: total,
        });
      } catch (err) {
        results.push({
          node_id: t.node_id,
          task_id: t.task_id,
          archived_new: 0,
          total_archived: this.db.countArchivedActivities(t.node_id, t.task_id),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    return results;
  }

  async broadcastChatMessage(
    targets: BroadcastTarget[],
    message: string,
    attachmentIds: string[] = [],
  ): Promise<BroadcastResultItem[]> {
    const files = attachmentIds.length > 0 ? this.readStoredAttachmentFiles(attachmentIds) : [];
    const results: BroadcastResultItem[] = [];

    await runWithConcurrency(targets, 4, async (target) => {
      const node = this.db.getNode(target.node_id);
      if (!node) {
        results.push({
          node_id: target.node_id,
          node_name: target.node_id,
          task_id: target.task_id,
          ok: false,
          error: '节点不存在',
        });
        return;
      }
      try {
        const uploaded =
          files.length > 0
            ? await this.artexClient.uploadChatFiles(node, 'task', target.task_id, files)
            : [];
        const res = await this.artexClient.sendChatMessage(
          node,
          target.task_id,
          message,
          uploaded.map((u) => ({ name: u.name, path: u.path, size: u.size })),
          target.seg,
        );
        results.push({
          node_id: node.id,
          node_name: node.name,
          task_id: target.task_id,
          ok: true,
          mode: res.mode,
          reply: res.reply,
        });
      } catch (err) {
        results.push({
          node_id: node.id,
          node_name: node.name,
          task_id: target.task_id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    const okCnt = results.filter((r) => r.ok).length;
    const failCnt = results.length - okCnt;
    this.db.addLog({
      level: failCnt > 0 ? 'warn' : 'info',
      category: 'session',
      title: `会话消息群发完成 (成功 ${okCnt} / 失败 ${failCnt})`,
      detail: message ? message.slice(0, 200) : `[${files.length} 个附件]`,
    });

    return results;
  }

  async suspendTask(node: NodePublic, taskId: string, action: 'pause' | 'resume' | 'stop') {
    this.forceCompleteWakeupGuards.delete(`${node.id}:${taskId}`);
    this.clearForceCompletePendingResume(node.id, taskId);
    const manualStatus = action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'running';
    this.db.markTaskManualTargetStatus(node.id, taskId, manualStatus);
    const status = await this.artexClient.suspendTask(node, taskId, action);
    for (const suspended of this.sessionReads) suspended.add(`${node.id}:${taskId}`);
    this.pendingSnapshots.delete(node.id);
    if (action === 'resume') {
      this.db.recordTaskResumed(node.id, taskId);
    } else {
      this.db.recordTaskSuspension(node.id, taskId, status);
    }
    return { ok: true, status };
  }

  async inspectRunningTaskForGuard(
    node: NodePublic,
    taskId: string,
  ): Promise<{
    reachable: boolean;
    status: string;
    paused: boolean;
    last_activity_unix: number;
    chat_running: boolean;
    active_intents_count: number;
    goals_total: number;
    goals_met: number;
    open_goals_count: number;
    in_flight: number;
    draining: boolean;
    drain_deadline_unix: number;
    llm_failover_state: string;
  }> {
    const [taskRes, chatRes, intentsRes, goalsRes] = await Promise.allSettled([
      this.artexClient.getTask(node, taskId),
      this.artexClient.getChatStatus(node, taskId),
      this.artexClient.listTaskIntents(node, taskId, 0, 100),
      this.artexClient.listTaskGoals(node, taskId),
    ]);
    if (taskRes.status !== 'fulfilled') {
      return {
        reachable: false,
        status: '',
        paused: false,
        last_activity_unix: 0,
        chat_running: false,
        active_intents_count: 0,
        goals_total: 0,
        goals_met: 0,
        open_goals_count: 0,
        in_flight: 0,
        draining: false,
        drain_deadline_unix: 0,
        llm_failover_state: '',
      };
    }
    const t = taskRes.value;
    const activeStates = new Set(['running', 'open', 'active', 'claimed']);
    const intents = intentsRes.status === 'fulfilled' ? intentsRes.value.items : [];
    const activeIntentsCount = intents.filter((it) =>
      activeStates.has(String(it.state || it.status || '').trim().toLowerCase()),
    ).length;
    const goals = goalsRes.status === 'fulfilled' ? goalsRes.value : [];
    const openGoalsCount = goals.filter(
      (g) => String(g.state || g.status || '').trim().toLowerCase() === 'open',
    ).length;
    return {
      reachable: true,
      status: normalizeTaskLifecycleStatus(t.status ?? t.task_status) || String(t.status || '').toLowerCase(),
      paused: t.paused === true || String(t.status || '').toLowerCase() === 'paused',
      last_activity_unix: Number(t.last_activity_unix || 0) || 0,
      chat_running: chatRes.status === 'fulfilled' ? Boolean(chatRes.value.running) : false,
      active_intents_count: activeIntentsCount,
      goals_total: Number(t.goals_total ?? goals.length ?? 0) || 0,
      goals_met: Number(t.goals_met ?? 0) || 0,
      open_goals_count: openGoalsCount,
      in_flight: Number(t.in_flight ?? 0) || 0,
      draining: Boolean((t as Record<string, unknown>).draining),
      drain_deadline_unix: Number((t as Record<string, unknown>).drain_deadline_unix || 0) || 0,
      llm_failover_state: String((t as Record<string, unknown>).llm_failover_state || '').trim().toLowerCase(),
    };
  }

  private async readRemoteTaskLifecycle(
    node: NodePublic,
    taskId: string,
  ): Promise<{ reachable: boolean; status: string; paused: boolean }> {
    try {
      const t = await this.artexClient.getTask(node, taskId);
      const status = normalizeTaskLifecycleStatus(t.status ?? t.task_status) || String(t.status || '').trim().toLowerCase();
      return {
        reachable: true,
        status,
        paused: t.paused === true || status === 'paused',
      };
    } catch {
      try {
        const tasks = await this.artexClient.listTasks(node);
        const matched = tasks.find((it) => String(it.id ?? it.task_id ?? '').trim() === String(taskId));
        if (!matched) return { reachable: false, status: '', paused: false };
        const status =
          normalizeTaskLifecycleStatus(matched.status ?? matched.task_status) ||
          String(matched.status || '').trim().toLowerCase();
        return {
          reachable: true,
          status,
          paused: matched.paused === true || status === 'paused',
        };
      } catch {
        return { reachable: false, status: '', paused: false };
      }
    }
  }

  private async ensureTaskResumedAfterWakeup(
    node: NodePublic,
    taskId: string,
    opts?: { allowSkipIfRunning?: boolean },
  ): Promise<{
    completed: boolean;
    leftPaused: boolean;
    resumeAttempted: boolean;
    recoveredFromRetry: boolean;
    error: string;
  }> {
    if (opts?.allowSkipIfRunning) {
      const probe = await this.readRemoteTaskLifecycle(node, taskId);
      if (probe.reachable) {
        if (probe.status === 'done') {
          return { completed: true, leftPaused: false, resumeAttempted: false, recoveredFromRetry: true, error: '' };
        }
        if (!probe.paused && probe.status === 'running') {
          return { completed: false, leftPaused: false, resumeAttempted: false, recoveredFromRetry: false, error: '' };
        }
      }
    }

    const delays = this.forceCompleteTiming.resumeRetryDelaysMs;
    let lastError = '';
    let resumeAttempted = false;
    let tunnelRefreshed = false;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, delays[attempt - 1]));
      }
      resumeAttempted = true;
      try {
        const nextStatus = await this.artexClient.suspendTask(node, taskId, 'resume');
        if (nextStatus === 'done') {
          return {
            completed: true,
            leftPaused: false,
            resumeAttempted: true,
            recoveredFromRetry: attempt > 0,
            error: '',
          };
        }
        return {
          completed: false,
          leftPaused: false,
          resumeAttempted: true,
          recoveredFromRetry: attempt > 0,
          error: '',
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (!tunnelRefreshed && node.access_mode !== 'direct' && isRetryableTransportError(err)) {
          this.tunnels.closeTunnel(node.id);
          tunnelRefreshed = true;
        }
        // Server may have already applied resume or transitioned to done even if the HTTP socket reset.
        const probe = await this.readRemoteTaskLifecycle(node, taskId);
        if (probe.reachable) {
          if (probe.status === 'done') {
            return {
              completed: true,
              leftPaused: false,
              resumeAttempted: true,
              recoveredFromRetry: true,
              error: '',
            };
          }
          if (!probe.paused && probe.status === 'running') {
            return {
              completed: false,
              leftPaused: false,
              resumeAttempted: true,
              recoveredFromRetry: true,
              error: '',
            };
          }
        }
      }
    }

    const finalProbe = await this.readRemoteTaskLifecycle(node, taskId);
    if (finalProbe.reachable && finalProbe.status === 'done') {
      return { completed: true, leftPaused: false, resumeAttempted, recoveredFromRetry: true, error: '' };
    }
    if (finalProbe.reachable && !finalProbe.paused && finalProbe.status === 'running') {
      return { completed: false, leftPaused: false, resumeAttempted, recoveredFromRetry: true, error: '' };
    }
    return {
      completed: false,
      leftPaused: true,
      resumeAttempted,
      recoveredFromRetry: false,
      error: lastError || 'resume 未确认恢复',
    };
  }

  private async reconcileOrphanRunningIntentsViaSSH(
    node: NodePublic,
    taskId: string,
    intentIds: string[],
  ): Promise<number> {
    const cleanIds = Array.from(new Set(intentIds.map((id) => id.trim()).filter((id) => /^\d+$/.test(id))));
    if (cleanIds.length === 0) return 0;
    if (this.orphanIntentReconcilerForTest) {
      return await this.orphanIntentReconcilerForTest(node, taskId, cleanIds);
    }
    if (!/^\d+$/.test(taskId.trim())) return 0;
    const secrets = this.db.getNodeSecrets(node.id);
    if (!secrets || (!secrets.ssh_password && !secrets.ssh_private_key)) return 0;

    let conn: SSHConnection | null = null;
    try {
      conn = await SSHConnection.connect(node, secrets, 15_000);
      const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
      const idList = cleanIds.join(',');
      const tidNum = taskId.trim();
      const sql =
        `UPDATE exploration_nodes SET state='stopped', completed_at=COALESCE(completed_at, NOW()), updated_at=NOW() ` +
        `WHERE exploration_id=(SELECT exploration_id FROM tasks WHERE id=${tidNum}) ` +
        `AND kind='intent' AND state IN ('running','active','claimed') ` +
        `AND id IN (${idList}) AND updated_at < NOW() - INTERVAL '30 minutes';`;
      const cmd =
        `PGC=$(docker ps --format '{{.Names}}' | grep -i postgres | head -n 1); ` +
        `[ -n "$PGC" ] || exit 0; ` +
        `docker exec "$PGC" psql -U artex -d artex -c ${shellQuote(sql)}`;
      const res = await conn.exec(cmd, {
        sudo: useSudo,
        sudoPassword: secrets.sudo_password,
        timeoutMs: 25_000,
      });
      const m = res.stdout.match(/\bUPDATE\s+(\d+)\b/);
      return m ? parseInt(m[1], 10) : 0;
    } catch {
      return 0;
    } finally {
      conn?.close();
    }
  }

  async drainCloseTask(
    node: NodePublic,
    taskId: string,
    opts?: { reason?: string; keepIntentIds?: number[]; timeoutMinutes?: number },
  ): Promise<{
    ok: true;
    mode: 'native_drain' | 'legacy_api_drain';
    status: string;
    draining: boolean;
    completed: boolean;
    cancelled_intents: number;
    deleted_open_goals: number;
    active_intents_remaining: number;
    timeout_minutes: number;
    drain_deadline_unix: number;
    cancel_errors: string[];
    message: string;
  }> {
    const baseline = this.db.getTaskStatusBaseline(node.id, taskId);
    if (!baseline || baseline.manual_target_status === 'done' || baseline.last_status === 'paused') {
      this.db.setTaskStatusBaseline(node.id, taskId, 'running', '');
    }
    const reason = (opts?.reason || '').trim() || '操作员启动收尾排水结单：待当前在跑意图完成后自动转为已完成';
    const timeoutMinutes =
      typeof opts?.timeoutMinutes === 'number' && Number.isFinite(opts.timeoutMinutes)
        ? Math.max(0, Math.min(120, Math.round(opts.timeoutMinutes)))
        : 15;

    const nativeRes = await this.artexClient
      .drainCloseTaskNative(node, taskId, {
        reason,
        keep_intent_ids: opts?.keepIntentIds,
        timeout_minutes: timeoutMinutes,
      })
      .catch(() => null);

    if (nativeRes?.supported) {
      const doneNow = normalizeTaskLifecycleStatus(nativeRes.status) === 'done';
      if (doneNow) {
        const tasks = await this.artexClient.listTasks(node).catch(() => null);
        this.evaluateTaskStatusTransitions(node, tasks || [{ id: taskId, status: 'done' }]);
        this.syncTerminalTaskState(node, taskId, 'done');
      }
      this.pendingSnapshots.delete(node.id);
      this.db.addLog({
        level: 'info',
        category: 'system',
        node_id: node.id,
        node_name: node.name,
        title: `收尾排水结单 ${node.name} #${taskId}`,
        detail: doneNow
          ? `模式=子机原生排水结单(ArtexStar) · 作废排队意图=${nativeRes.cancelled_intents} · 移除目标=${nativeRes.deleted_open_goals} · 无在跑意图已立即转完成`
          : `模式=子机原生排水结单(ArtexStar) · 作废排队意图=${nativeRes.cancelled_intents} · 移除目标=${nativeRes.deleted_open_goals} · 剩余在跑=${nativeRes.active_intents_remaining}（跑完自动落done · 兜底超时=${nativeRes.timeout_minutes}m）`,
      });
      return {
        ok: true,
        mode: 'native_drain',
        status: doneNow ? 'done' : nativeRes.status,
        draining: nativeRes.draining,
        completed: doneNow,
        cancelled_intents: nativeRes.cancelled_intents,
        deleted_open_goals: nativeRes.deleted_open_goals,
        active_intents_remaining: nativeRes.active_intents_remaining,
        timeout_minutes: nativeRes.timeout_minutes,
        drain_deadline_unix: nativeRes.drain_deadline_unix,
        cancel_errors: nativeRes.cancel_errors,
        message: nativeRes.message,
      };
    }

    // Legacy fallback: cancel queued open/paused intents + delete open goals (goalless drain).
    const keepSet = new Set((opts?.keepIntentIds || []).map((x) => Number(x)).filter((x) => x > 0));
    await this.artexClient
      .addTaskConstraint(
        node,
        taskId,
        '本任务已进入收尾排水模式，禁止新增任何探索或探测意图，待在跑意图完成后自动结单',
        'deny',
      )
      .catch(() => undefined);
    const intentsRes = await this.artexClient.listTaskIntents(node, taskId, 0, 200).catch(() => ({ items: [] }));
    let cancelled = 0;
    let activeRemaining = 0;
    const cancelErrors: string[] = [];
    for (const it of intentsRes.items || []) {
      const iid = Number(it.id ?? it.intent_id ?? 0);
      const st = String(it.state || it.status || '').trim().toLowerCase();
      if (st === 'running') {
        activeRemaining++;
      } else if (st === 'open' || st === 'paused') {
        if (keepSet.has(iid)) {
          activeRemaining++;
          continue;
        }
        try {
          await this.artexClient.controlTaskIntent(node, taskId, iid, 'cancel', reason);
          cancelled++;
        } catch (err) {
          cancelErrors.push(`#${iid}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const goals = await this.artexClient.listTaskGoals(node, taskId).catch(() => []);
    let deletedGoals = 0;
    for (const g of goals) {
      const gid = Number(g.id ?? 0);
      const gst = String(g.state || g.status || '').trim().toLowerCase();
      if (gid > 0 && (!gst || gst === 'open')) {
        await this.artexClient
          .deleteTaskGoal(node, taskId, gid)
          .then(() => {
            deletedGoals++;
          })
          .catch(() => undefined);
      }
    }
    if (activeRemaining === 0) {
      const fc = await this.forceCompleteTask(node, taskId, { reason, backgroundWakeup: true });
      return {
        ok: true,
        mode: 'legacy_api_drain',
        status: fc.completed ? 'done' : 'running',
        draining: false,
        completed: fc.completed,
        cancelled_intents: cancelled + fc.cancelled_intents,
        deleted_open_goals: deletedGoals + fc.deleted_open_goals,
        active_intents_remaining: 0,
        timeout_minutes: timeoutMinutes,
        drain_deadline_unix: 0,
        cancel_errors: [...cancelErrors, ...fc.cancel_errors],
        message: '无在跑意图，已通过兼容模式直接结单完成',
      };
    }
    this.pendingSnapshots.delete(node.id);
    this.db.addLog({
      level: 'info',
      category: 'system',
      node_id: node.id,
      node_name: node.name,
      title: `收尾排水结单 ${node.name} #${taskId}`,
      detail: `模式=兼容API排水结单 · 作废排队意图=${cancelled} · 移除目标=${deletedGoals} · 剩余在跑=${activeRemaining}`,
    });
    return {
      ok: true,
      mode: 'legacy_api_drain',
      status: 'running',
      draining: true,
      completed: false,
      cancelled_intents: cancelled,
      deleted_open_goals: deletedGoals,
      active_intents_remaining: activeRemaining,
      timeout_minutes: timeoutMinutes,
      drain_deadline_unix: 0,
      cancel_errors: cancelErrors,
      message: `已作废 ${cancelled} 条排队意图并移除 ${deletedGoals} 条未达成目标，待剩余 ${activeRemaining} 条在跑意图结束后自动结单`,
    };
  }

  async forceCompleteTask(
    node: NodePublic,
    taskId: string,
    opts?: { reason?: string; backgroundWakeup?: boolean },
  ): Promise<{
    ok: true;
    mode: 'api_instant' | 'chat_fallback';
    native_fast_path?: boolean;
    completed: boolean;
    constraint_added: boolean;
    total_active_intents: number;
    cancelled_intents: number;
    orphan_intents_reconciled?: number;
    cancel_errors: string[];
    open_goals_found: number;
    deleted_open_goals: number;
    delete_goal_errors: string[];
    fact_id_hint: string | null;
    resumed_from_paused: boolean;
    planner_wakeup_attempted: boolean;
    post_pause_cancelled_intents: number;
    planner_wakeup_error?: string;
    background_wakeup_queued?: boolean;
    left_paused: boolean;
    chat_dispatched: boolean;
    reply_preview: string;
  }> {
    const baseline = this.db.getTaskStatusBaseline(node.id, taskId);
    // Keep last_status = 'running' and clear manual_target_status !== 'done' so running -> done triggers status hooks.
    if (!baseline || baseline.manual_target_status === 'done' || baseline.last_status === 'paused') {
      this.db.setTaskStatusBaseline(node.id, taskId, 'running', '');
    }

    const reason = (opts?.reason || '').trim() || '操作员人工裁决提前结单，终止探索并豁免量化条件';
    const constraintText =
      '本任务已由人工裁决结单，仅禁止 Planner 新增任何探索/探测意图（不限制 MainAgent 只读盘点）';

    // ArtexStar native zero-LLM instant completion path: POST /api/tasks/{id}/force-complete
    const nativeRes = await this.artexClient.forceCompleteTaskNative(node, taskId, reason).catch(() => null);
    if (nativeRes?.supported && nativeRes.ok && normalizeTaskLifecycleStatus(nativeRes.status) === 'done') {
      this.clearForceCompletePendingResume(node.id, taskId);
      this.clearForceCompleteWakeupGuard(node.id, taskId);
      const curBase = this.db.getTaskStatusBaseline(node.id, taskId);
      if (!curBase || curBase.last_status === 'paused' || curBase.manual_target_status === 'done') {
        this.db.setTaskStatusBaseline(node.id, taskId, 'running', '');
      }
      const tasks = await this.artexClient.listTasks(node).catch(() => null);
      this.evaluateTaskStatusTransitions(node, tasks || [{ id: taskId, status: 'done' }]);
      this.syncTerminalTaskState(node, taskId, 'done');
      this.pendingSnapshots.delete(node.id);
      this.db.addLog({
        level: 'info',
        category: 'system',
        node_id: node.id,
        node_name: node.name,
        title: `极速结单任务 ${node.name} #${taskId}`,
        detail: `模式=子机原生零LLM秒结单(ArtexStar) · 软终止意图=${nativeRes.cancelled_intents} · 移除未达成目标=${nativeRes.deleted_open_goals} · 状态=已完成（已触发收获钩子）`,
      });
      return {
        ok: true,
        mode: 'api_instant',
        native_fast_path: true,
        completed: true,
        constraint_added: true,
        total_active_intents: nativeRes.cancelled_intents + nativeRes.cancel_errors.length,
        cancelled_intents: nativeRes.cancelled_intents,
        cancel_errors: nativeRes.cancel_errors,
        open_goals_found: nativeRes.deleted_open_goals,
        deleted_open_goals: nativeRes.deleted_open_goals,
        delete_goal_errors: [],
        fact_id_hint: null,
        resumed_from_paused: false,
        planner_wakeup_attempted: false,
        post_pause_cancelled_intents: 0,
        left_paused: false,
        chat_dispatched: false,
        reply_preview: '',
      };
    }

    let constraintAdded = false;
    try {
      await this.artexClient.addTaskConstraint(node, taskId, constraintText, 'deny');
      constraintAdded = true;
    } catch {
      // Fallback to MainAgent set_constraints instruction below
    }

    const [taskRes, intentsRes, goalsRes] = await Promise.allSettled([
      this.artexClient.getTask(node, taskId),
      this.artexClient.listTaskIntents(node, taskId, 0, 300),
      this.artexClient.listTaskGoals(node, taskId),
    ]);

    const taskInfo = taskRes.status === 'fulfilled' ? taskRes.value : null;
    const intentItems = intentsRes.status === 'fulfilled' ? intentsRes.value.items : [];

    const activeStates = new Set(['running', 'open', 'paused', 'active', 'claimed']);
    const cancelErrors: string[] = [];
    const deleteGoalErrors: string[] = [];

    const collectActiveIntentIds = (items: Array<Record<string, unknown>>): string[] =>
      Array.from(
        new Set(
          items
            .filter((it) => activeStates.has(String(it.state || it.status || '').trim().toLowerCase()))
            .map((it) => String(it.intent_id ?? it.id ?? '').trim())
            .filter(Boolean),
        ),
      );

    const cancelIntentBatch = async (ids: string[]): Promise<{ cancelled: number; failedIds: string[] }> => {
      let cancelled = 0;
      const failedIds: string[] = [];
      if (ids.length === 0) return { cancelled, failedIds };
      await runWithConcurrency(ids, 4, async (iid) => {
        try {
          await this.artexClient.controlTaskIntent(node, taskId, iid, 'cancel', reason, 'soft');
          cancelled++;
        } catch {
          try {
            await this.artexClient.controlTaskIntent(node, taskId, iid, 'cancel', reason, 'hard');
            cancelled++;
          } catch (err) {
            failedIds.push(iid);
            if (cancelErrors.length < 5) {
              cancelErrors.push(`#${iid}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      });
      return { cancelled, failedIds };
    };

    const deleteOpenGoalsBatch = async (
      goals: Array<Record<string, unknown>>,
    ): Promise<{ found: number; deleted: number }> => {
      const openGoalIds = Array.from(
        new Set(
          goals
            .filter((g) => String(g.state || g.status || '').trim().toLowerCase() === 'open')
            .map((g) => String(g.id ?? g.goal_id ?? '').trim())
            .filter(Boolean),
        ),
      );
      let deleted = 0;
      if (openGoalIds.length > 0) {
        await runWithConcurrency(openGoalIds, 4, async (gid) => {
          try {
            await this.artexClient.deleteTaskGoal(node, taskId, gid);
            deleted++;
          } catch (err) {
            if (deleteGoalErrors.length < 5) {
              deleteGoalErrors.push(`goal#${gid}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        });
      }
      return { found: openGoalIds.length, deleted };
    };

    const targetIntentIds = collectActiveIntentIds(intentItems);
    const seenIntentIds = new Set(targetIntentIds);
    let totalActiveIntents = targetIntentIds.length;
    const initialCancel = await cancelIntentBatch(targetIntentIds);
    let cancelledIntents = initialCancel.cancelled;
    let orphanIntentsReconciled = 0;

    let openGoalsFound = 0;
    let deletedOpenGoals = 0;
    if (goalsRes.status === 'fulfilled') {
      const initialGoals = await deleteOpenGoalsBatch(goalsRes.value);
      openGoalsFound = initialGoals.found;
      deletedOpenGoals = initialGoals.deleted;
    }

    if (initialCancel.failedIds.length > 0 && goalsRes.status === 'fulfilled' && deleteGoalErrors.length === 0) {
      const reconciled = await this.reconcileOrphanRunningIntentsViaSSH(node, taskId, initialCancel.failedIds);
      if (reconciled > 0) {
        orphanIntentsReconciled += reconciled;
        cancelledIntents += reconciled;
      }
    }

    const taskGuardKey = `${node.id}:${taskId}`;
    let resumedFromPaused = false;
    let initialResumeLeftPaused = false;
    let initialResumeCompleted = false;
    const rawStatus = String(taskInfo?.status || '').trim().toLowerCase();
    if (rawStatus === 'paused' || taskInfo?.paused === true) {
      this.markForceCompleteWakeupGuard(node.id, taskId, 90_000);
      const initRecovery = await this.ensureTaskResumedAfterWakeup(node, taskId);
      if (initRecovery.completed) {
        resumedFromPaused = true;
        initialResumeCompleted = true;
      } else if (!initRecovery.leftPaused) {
        resumedFromPaused = true;
      } else {
        initialResumeLeftPaused = true;
      }
    }

    const ensureRunningBaselineBeforeDoneEval = () => {
      const curBase = this.db.getTaskStatusBaseline(node.id, taskId);
      if (!curBase || curBase.last_status === 'paused' || curBase.manual_target_status === 'done') {
        this.db.setTaskStatusBaseline(node.id, taskId, 'running', '');
      }
    };

    // 0.4.8 zero-LLM instant completion path: when all open goals are removed via API and no active intents remain,
    // ARTEX's plannerLoop completes the task automatically without asking the LLM to fake prove_goal evidence.
    if (goalsRes.status === 'fulfilled' && deleteGoalErrors.length === 0) {
      let completed = initialResumeCompleted;
      if (completed) {
        this.clearForceCompletePendingResume(node.id, taskId);
        this.clearForceCompleteWakeupGuard(node.id, taskId);
        ensureRunningBaselineBeforeDoneEval();
        const tasks = await this.artexClient.listTasks(node).catch(() => null);
        if (tasks) this.evaluateTaskStatusTransitions(node, tasks);
      } else {
        for (const waitMs of this.forceCompleteTiming.initialPollMs) {
          await new Promise((r) => setTimeout(r, waitMs));
          try {
            const tasks = await this.artexClient.listTasks(node);
            const matched = tasks.find((t) => String(t.id ?? t.task_id ?? '').trim() === String(taskId));
            if (matched && normalizeTaskLifecycleStatus(matched.status ?? matched.task_status) === 'done') {
              completed = true;
              this.clearForceCompletePendingResume(node.id, taskId);
              this.clearForceCompleteWakeupGuard(node.id, taskId);
              ensureRunningBaselineBeforeDoneEval();
              this.evaluateTaskStatusTransitions(node, tasks);
              break;
            }
          } catch {
            // retry next poll
          }
        }
      }

      let plannerWakeupAttempted = false;
      let postPauseCancelledIntents = 0;
      let plannerWakeupError = '';
      let leftPaused = initialResumeLeftPaused;
      let backgroundWakeupQueued = false;

      const scheduleDelayedChecks = (stillPaused: boolean) => {
        // Keep pause-hook suppression alive across delayed checks (and longer if still stranded in paused).
        this.markForceCompleteWakeupGuard(node.id, taskId, stillPaused ? 300_000 : 45_000);
        let delayedDone = false;
        for (const delayMs of this.forceCompleteTiming.delayedCheckMs) {
          const timer = setTimeout(() => {
            if (delayedDone) return;
            void (async () => {
              try {
                let tasks = await this.artexClient.listTasks(node);
                let matched = tasks.find((t) => String(t.id ?? t.task_id ?? '').trim() === String(taskId));
                let curStatus = matched
                  ? normalizeTaskLifecycleStatus(matched.status ?? matched.task_status)
                  : '';
                if (
                  matched &&
                  (matched.paused === true || curStatus === 'paused') &&
                  (this.forceCompleteWakeupGuards.has(taskGuardKey) || this.pendingForceCompleteResumes.has(taskGuardKey))
                ) {
                  await this.artexClient.suspendTask(node, taskId, 'resume').catch((err) => {
                    if (node.access_mode !== 'direct' && isRetryableTransportError(err)) {
                      this.tunnels.closeTunnel(node.id);
                    }
                  });
                  await new Promise((r) => setTimeout(r, 400));
                  tasks = await this.artexClient.listTasks(node).catch(() => tasks);
                  matched = tasks.find((t) => String(t.id ?? t.task_id ?? '').trim() === String(taskId));
                  curStatus = matched
                    ? normalizeTaskLifecycleStatus(matched.status ?? matched.task_status)
                    : '';
                }
                if (matched && curStatus === 'running' && matched.paused !== true) {
                  this.clearForceCompletePendingResume(node.id, taskId);
                }
                if (matched && curStatus === 'done') {
                  delayedDone = true;
                  this.clearForceCompletePendingResume(node.id, taskId);
                  this.clearForceCompleteWakeupGuard(node.id, taskId);
                  ensureRunningBaselineBeforeDoneEval();
                  this.syncTerminalTaskState(node, taskId, 'done');
                }
                this.evaluateTaskStatusTransitions(node, tasks);
              } catch {
                // best-effort delayed reconciliation
              }
            })();
          }, delayMs);
          if (typeof timer.unref === 'function') timer.unref();
        }
      };

      const runWakeupCycle = async (isBackground: boolean): Promise<void> => {
        let pauseAttempted = false;
        let resumeAttempted = false;
        // Guard against concurrent snapshots/timers misinterpreting the internal pause as running -> paused.
        this.markForceCompleteWakeupGuard(node.id, taskId, 90_000);
        try {
          pauseAttempted = true;
          await this.artexClient.suspendTask(node, taskId, 'pause');
          await new Promise((r) => setTimeout(r, this.forceCompleteTiming.postPauseDelayMs));
          // Re-scan after pause to sweep any race-spawned intents/open goals before resuming.
          const [postIntentsRes, postGoalsRes] = await Promise.allSettled([
            this.artexClient.listTaskIntents(node, taskId, 0, 300),
            this.artexClient.listTaskGoals(node, taskId),
          ]);
          if (postIntentsRes.status === 'fulfilled') {
            const stragglerIds = collectActiveIntentIds(postIntentsRes.value.items);
            for (const iid of stragglerIds) {
              if (!seenIntentIds.has(iid)) {
                seenIntentIds.add(iid);
                totalActiveIntents++;
              }
            }
            if (stragglerIds.length > 0) {
              const postCancel = await cancelIntentBatch(stragglerIds);
              postPauseCancelledIntents = postCancel.cancelled;
              if (postCancel.failedIds.length > 0) {
                const reconciled = await this.reconcileOrphanRunningIntentsViaSSH(node, taskId, postCancel.failedIds);
                if (reconciled > 0) {
                  orphanIntentsReconciled += reconciled;
                  postPauseCancelledIntents += reconciled;
                }
              }
              cancelledIntents += postPauseCancelledIntents;
            }
          }
          if (postGoalsRes.status === 'fulfilled') {
            const stragglerGoals = await deleteOpenGoalsBatch(postGoalsRes.value);
            openGoalsFound += stragglerGoals.found;
            deletedOpenGoals += stragglerGoals.deleted;
          }
        } catch (err) {
          plannerWakeupError = err instanceof Error ? err.message : String(err);
        }

        // Always verify & recover out of paused whenever pause was attempted — even if pause/sweep threw fetch failed.
        if (pauseAttempted) {
          const recovery = await this.ensureTaskResumedAfterWakeup(node, taskId, {
            allowSkipIfRunning: Boolean(plannerWakeupError),
          });
          resumeAttempted = recovery.resumeAttempted;
          if (recovery.completed) {
            completed = true;
            plannerWakeupError = '';
            leftPaused = false;
          } else if (recovery.leftPaused) {
            leftPaused = true;
            if (recovery.error) {
              plannerWakeupError = plannerWakeupError
                ? `${plannerWakeupError}; 恢复失败(${recovery.error})`
                : recovery.error;
            }
          } else {
            leftPaused = false;
            if (recovery.recoveredFromRetry && !recovery.error) {
              plannerWakeupError = '';
            }
          }
        }

        // Re-assert running baseline so running -> done triggers harvest hook once ARTEX settles.
        this.db.setTaskStatusBaseline(node.id, taskId, 'running', '');

        if (completed) {
          this.clearForceCompletePendingResume(node.id, taskId);
          this.clearForceCompleteWakeupGuard(node.id, taskId);
          this.syncTerminalTaskState(node, taskId, 'done');
          const tasks = await this.artexClient.listTasks(node).catch(() => null);
          if (tasks) this.evaluateTaskStatusTransitions(node, tasks);
        } else if (!leftPaused && resumeAttempted) {
          for (const waitMs of this.forceCompleteTiming.postResumePollMs) {
            await new Promise((r) => setTimeout(r, waitMs));
            try {
              const tasks = await this.artexClient.listTasks(node);
              const matched = tasks.find((t) => String(t.id ?? t.task_id ?? '').trim() === String(taskId));
              if (matched && normalizeTaskLifecycleStatus(matched.status ?? matched.task_status) === 'done') {
                completed = true;
                this.clearForceCompletePendingResume(node.id, taskId);
                this.clearForceCompleteWakeupGuard(node.id, taskId);
                ensureRunningBaselineBeforeDoneEval();
                this.evaluateTaskStatusTransitions(node, tasks);
                break;
              }
            } catch {
              // retry next poll
            }
          }
        }

        if (completed) {
          this.clearForceCompletePendingResume(node.id, taskId);
          this.clearForceCompleteWakeupGuard(node.id, taskId);
          this.syncTerminalTaskState(node, taskId, 'done');
        } else {
          if (leftPaused) {
            this.markForceCompletePendingResume(node.id, taskId, reason);
          } else {
            this.clearForceCompletePendingResume(node.id, taskId);
          }
          scheduleDelayedChecks(leftPaused);
        }

        if (isBackground) {
          this.pendingSnapshots.delete(node.id);
          this.db.addLog({
            level: leftPaused ? 'warn' : 'info',
            category: 'system',
            node_id: node.id,
            node_name: node.name,
            title: `极速结单后台唤醒完成 ${node.name} #${taskId}`,
            detail: `补清意图=${postPauseCancelledIntents} · 状态=${completed ? '已完成（已触发收获钩子）' : leftPaused ? '滞留暂停态（已安排延迟恢复并加入巡检自愈队列）' : '待引擎落终态'}${plannerWakeupError ? ` · 错误=${plannerWakeupError}` : ''}`,
          });
        }
      };

      if (!completed) {
        plannerWakeupAttempted = true;
        if (opts?.backgroundWakeup) {
          backgroundWakeupQueued = true;
          this.markForceCompleteWakeupGuard(node.id, taskId, 90_000);
          void runWakeupCycle(true).catch(() => {
            // errors logged inside runWakeupCycle
          });
        } else {
          await runWakeupCycle(false);
        }
      } else {
        this.clearForceCompletePendingResume(node.id, taskId);
        this.clearForceCompleteWakeupGuard(node.id, taskId);
        this.syncTerminalTaskState(node, taskId, 'done');
      }

      this.pendingSnapshots.delete(node.id);
      const wakeupSummary = backgroundWakeupQueued
        ? ' · 已转后台异步执行 pause→resume 唤醒'
        : plannerWakeupAttempted
          ? plannerWakeupError
            ? ` · 卡死唤醒失败(${plannerWakeupError})`
            : postPauseCancelledIntents > 0
              ? ` · 卡死唤醒=pause→补清${postPauseCancelledIntents}意图→resume`
              : ' · 卡死唤醒=pause→resume'
          : '';
      const orphanSummary = orphanIntentsReconciled > 0 ? ` · 孤儿意图SSH兜底修复=${orphanIntentsReconciled}` : '';
      this.db.addLog({
        level: leftPaused ? 'warn' : 'info',
        category: 'system',
        node_id: node.id,
        node_name: node.name,
        title: `极速结单任务 ${node.name} #${taskId}`,
        detail: `模式=API直通秒结单 · 约束=${constraintAdded ? '已写入' : '跳过'} · 软终止意图=${cancelledIntents}/${totalActiveIntents}${orphanSummary} · 移除未达成目标=${deletedOpenGoals}/${openGoalsFound}${wakeupSummary} · 状态=${completed ? '已完成（已触发收获钩子）' : backgroundWakeupQueued ? '后台唤醒中（已秒回）' : leftPaused ? '滞留暂停态（已安排后台自动恢复）' : '待引擎落终态'}`,
      });

      return {
        ok: true,
        mode: 'api_instant',
        completed,
        constraint_added: constraintAdded,
        total_active_intents: totalActiveIntents,
        cancelled_intents: cancelledIntents,
        ...(orphanIntentsReconciled > 0 ? { orphan_intents_reconciled: orphanIntentsReconciled } : {}),
        cancel_errors: cancelErrors,
        open_goals_found: openGoalsFound,
        deleted_open_goals: deletedOpenGoals,
        delete_goal_errors: deleteGoalErrors,
        fact_id_hint: null,
        resumed_from_paused: resumedFromPaused,
        planner_wakeup_attempted: plannerWakeupAttempted,
        post_pause_cancelled_intents: postPauseCancelledIntents,
        ...(plannerWakeupError ? { planner_wakeup_error: plannerWakeupError } : {}),
        ...(backgroundWakeupQueued ? { background_wakeup_queued: true } : {}),
        left_paused: leftPaused,
        chat_dispatched: false,
        reply_preview: '',
      };
    }

    // Legacy fallback path (older nodes lacking /api/tasks/:id/goals)
    const explorationNodes = await this.artexClient.listExplorationNodes(node, taskId, 1, 100).catch(() => []);
    const preferredFact = explorationNodes.find(
      (n) => String(n.kind || '').trim().toLowerCase() === 'fact' && Number(n.id || 0) > 0,
    );
    const confirmedFinding = explorationNodes.find(
      (n) =>
        String(n.kind || '').trim().toLowerCase() === 'finding' &&
        String(n.state || '').trim().toLowerCase() === 'confirmed' &&
        Number(n.id || 0) > 0,
    );
    const factNodeId = Number(preferredFact?.id || confirmedFinding?.id || 0);
    const factIdHint = Number.isSafeInteger(factNodeId) && factNodeId > 0 ? String(factNodeId) : '';

    const chatStatus = await this.artexClient.getChatStatus(node, taskId).catch(() => ({ running: false }));
    if (chatStatus.running) {
      await this.artexClient.stopChat(node, taskId).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }

    const prompt = [
      '主控已执行【极速提前结单】预处理：',
      constraintAdded
        ? '1. 防扩展约束已由接口直接落库（无需重复设置）；'
        : '1. 请先调用 set_constraints（type=deny）写入约束：「本任务已由人工裁决结单，仅禁止 Planner 新增任何探索/探测意图（不限制 MainAgent 只读盘点）」；',
      cancelledIntents > 0
        ? `2. 已通过接口软终止 ${cancelledIntents}/${targetIntentIds.length} 条在跑/排队意图；`
        : '2. 请核对 graph_overview，若仍有 open 意图请先调用 cancel_intent 清空；',
      '3. 请立即调用 add_hint 唤醒 Planner，明确下达两条最高优先级指令：',
      '   - 若仍有残留 running 意图立即调用 kill_work 终止，禁止新领或新建任何探索意图；',
      factIdHint
        ? `   - 直接复用已有已确认证据节点 #${factIdHint}（或任务内任意已有 fact / confirmed 漏洞节点 ID，无需新建 fact、严禁使用 pending 漏洞）作为 evidence_id，逐个调用 prove_goal 将所有未达成目标置为 met（reason 注明“人工已裁决提前结单并豁免量化条件”），驱动任务自动转为「已完成」；`
        : '   - 直接复用任务内任意已有 fact / confirmed 漏洞节点 ID（或由 cancel_intent 自动生成的留痕 fact，严禁使用 pending 漏洞）作为 evidence_id，逐个调用 prove_goal 将所有未达成目标置为 met（reason 注明“人工已裁决提前结单并豁免量化条件”），驱动任务自动转为「已完成」；',
      '4. 完成上述步骤后仅用一句话回复 hint ID 与选用的 evidence_id 即结束本轮（释放会话空闲，等待系统自动触发全量凭据收获钩子）。',
    ].join('\n');

    let replyPreview = '';
    try {
      const chatRes = await this.artexClient.sendChatMessage(node, taskId, prompt);
      replyPreview = String(chatRes.reply || '').trim().slice(0, 300);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `已写入约束=${constraintAdded}、软终止意图 ${cancelledIntents}/${targetIntentIds.length}，但通知 MainAgent 收官失败: ${errMsg}`,
      );
    }

    this.pendingSnapshots.delete(node.id);
    for (const delayMs of [12_000, 30_000]) {
      const timer = setTimeout(() => {
        void this.artexClient
          .listTasks(node)
          .then((tasks) => {
            this.evaluateTaskStatusTransitions(node, tasks);
          })
          .catch(() => undefined);
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    this.db.addLog({
      level: 'info',
      category: 'system',
      node_id: node.id,
      node_name: node.name,
      title: `极速结单任务 ${node.name} #${taskId}`,
      detail: `模式=对话回退 · 约束=${constraintAdded ? 'API已写入' : '回退MainAgent'} · 软终止意图=${cancelledIntents}/${targetIntentIds.length} · 证据ID提示=${factIdHint || '自动'} · 已唤醒Planner收官（完成后将自动触发收获钩子）`,
    });

    return {
      ok: true,
      mode: 'chat_fallback',
      completed: false,
      constraint_added: constraintAdded,
      total_active_intents: totalActiveIntents,
      cancelled_intents: cancelledIntents,
      cancel_errors: cancelErrors,
      open_goals_found: openGoalsFound,
      deleted_open_goals: deletedOpenGoals,
      delete_goal_errors: deleteGoalErrors,
      fact_id_hint: factIdHint || null,
      resumed_from_paused: resumedFromPaused,
      planner_wakeup_attempted: false,
      post_pause_cancelled_intents: 0,
      left_paused: initialResumeLeftPaused,
      chat_dispatched: true,
      reply_preview: replyPreview,
    };
  }

  private async rescueCompletedTaskDiskCredentialsQuiet(
    node: NodePublic,
    taskId: string,
    taskName: string,
    toStatus: string,
    explorationId?: string,
  ): Promise<number> {
    const cleanTid = String(taskId || '').trim();
    if (!/^[1-9]\d{0,9}$/.test(cleanTid)) return 0;
    const rawExpId = String(explorationId || '').trim();
    const cleanExpId = /^[1-9]\d{0,9}$/.test(rawExpId) ? rawExpId : cleanTid;
    const dedupKey = `${node.id}:${cleanTid}`;
    if (this.terminalDiskRescueInFlight.has(dedupKey)) return 0;
    const prevAt = this.terminalDiskRescuedAt.get(dedupKey);
    if (prevAt && Date.now() - prevAt < 10 * 60_000) return 0;

    const runner = this.terminalDiskRescueRunnerForTest;
    let secrets: NodeSecrets | null = null;
    if (!runner) {
      try {
        secrets = this.db.getNodeSecrets(node.id);
      } catch {
        return 0;
      }
      if (!secrets || (!secrets.ssh_password && !secrets.ssh_private_key)) return 0;
    }

    this.terminalDiskRescueInFlight.add(dedupKey);
    try {
      const knownCredHashes = new Set<string>(this.db.getDismissedCredentialHashes());
      const knownFullSecrets: string[] = [];
      const pushKnown = (c: { secret?: string; domain?: string; username?: string }) => {
        knownCredHashes.add(computeCredentialTagKey(c));
        const s = (c.secret || '').trim();
        if (s.length >= 18) knownFullSecrets.push(s);
      };
      for (const c of this.db.listArchivedCredentials()) pushKnown(c);
      for (const c of this.db.listPreservedCredentials()) pushKnown(c);
      for (const c of this.db.listManualCredentials()) pushKnown(c);
      const candActs = this.db.listCredentialCandidateActivities({ nodeId: node.id, taskId: cleanTid });
      const rep = this.db.getTaskReport(node.id, cleanTid);
      const repInput = rep?.markdown ? [rep] : [];
      for (const c of extractCredentialsAndKeys([], candActs, [], repInput)) pushKnown(c);

      const cmd = buildRemoteTaskDiskScanScript(node.deploy_dir || '/opt/artex', cleanTid, cleanExpId);
      let execRes: { code: number; stdout: string; stderr: string };
      if (runner) {
        execRes = await runner(node, cleanTid, cmd);
      } else {
        let conn: SSHConnection | null = null;
        try {
          conn = await SSHConnection.connect(node, secrets!, 15_000);
          const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
          execRes = await conn.exec(cmd, {
            sudo: useSudo,
            sudoPassword: secrets!.sudo_password,
            timeoutMs: 45_000,
          });
        } finally {
          conn?.close();
        }
      }
      if (execRes.code !== 0) {
        const stderrHint = (execRes.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 180);
        try {
          this.db.addLog({
            level: 'warn',
            category: 'session',
            node_id: node.id,
            node_name: node.name,
            title: `结单扫盘补捞执行失败：${taskName} (${toStatus})`,
            detail: `task=${cleanTid} exit=${execRes.code}${stderrHint ? ` stderr=${stderrHint}` : ''}`,
          });
        } catch {
          // ignore closed db
        }
        return 0;
      }

      const parsed = parseRemoteTaskDiskScanOutput(execRes.stdout, {
        nodeId: node.id,
        nodeName: node.name,
        taskId: cleanTid,
        taskName,
        knownCredHashes,
        knownFullSecrets,
        notePrefix: '结单自动扫盘补捞',
      });
      // Re-check dismissed hashes right before persistence to close TOCTOU window if archived mid-scan.
      const latestDismissed = new Set<string>(this.db.getDismissedCredentialHashes());
      const rescuedToSave = parsed.rescued.filter((rc) => !latestDismissed.has(rc.cred_hash));
      if (toStatus === 'done' || rescuedToSave.length > 0) {
        this.terminalDiskRescuedAt.set(dedupKey, Date.now());
      }
      if (rescuedToSave.length === 0) return 0;

      const saved = this.db.upsertPreservedCredentials(
        rescuedToSave.map((rc) => ({
          source: 'session_extract' as const,
          kind: rc.kind,
          provider_group: rc.provider_group,
          label: rc.label,
          domain: rc.domain,
          username: rc.username,
          secret: rc.secret,
          note: rc.note || '结单自动扫盘补捞',
          context_snippet: rc.context_snippet || rc.note || '',
          sources: [
            {
              node_id: node.id,
              node_name: node.name,
              task_id: cleanTid,
              task_name: taskName,
            },
          ],
        })),
      );
      if (saved > 0) {
        this.db.addLog({
          level: 'info',
          category: 'session',
          node_id: node.id,
          node_name: node.name,
          title: `结单自动扫盘补捞 ${saved} 条遗漏凭据：${taskName} (${toStatus})`,
          detail: rescuedToSave
            .slice(0, 12)
            .map((r) => `${r.secret_masked} (${r.source_file || r.kind})`)
            .join(', '),
        });
        this.afterCredentialCollectHook?.([node.id]);
      }
      return saved;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 180);
      try {
        this.db.addLog({
          level: 'warn',
          category: 'session',
          node_id: node.id,
          node_name: node.name,
          title: `结单扫盘补捞异常：${taskName} (${toStatus})`,
          detail: `task=${cleanTid} err=${msg || 'unknown'}`,
        });
      } catch {
        // ignore closed db
      }
      return 0;
    } finally {
      this.terminalDiskRescueInFlight.delete(dedupKey);
    }
  }

  evaluateTaskStatusTransitions(node: NodePublic, tasks: Array<Record<string, unknown>>): void {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    let rules: StatusHookRuleRecord[] = [];
    try {
      rules = this.db.listStatusHookRules();
    } catch {
      return;
    }
    const enabledRules = rules.filter((r) => r.enabled && r.prompt.trim() !== '');

    for (const t of tasks) {
      const taskId = String(t.id ?? t.task_id ?? '').trim();
      if (!taskId) continue;
      const curStatus = normalizeTaskLifecycleStatus(t.status ?? t.task_status);
      if (!curStatus) continue;
      const taskName = String(t.name ?? t.task_name ?? t.description ?? `Task #${taskId}`).trim();

      const wakeupKey = `${node.id}:${taskId}`;
      const wakeupGuardUntil = this.forceCompleteWakeupGuards.get(wakeupKey);
      const hasPendingResume = this.pendingForceCompleteResumes.has(wakeupKey);
      let guardActive = false;
      if (wakeupGuardUntil !== undefined) {
        if (Date.now() > wakeupGuardUntil) {
          this.forceCompleteWakeupGuards.delete(wakeupKey);
        } else {
          guardActive = true;
        }
      }
      if (guardActive || hasPendingResume) {
        if (curStatus === 'paused' || t.paused === true) {
          // Suppress transient pause observed during internal forceCompleteTask wakeup so baseline stays 'running'
          // and hook-running-to-paused is never falsely fired.
          continue;
        }
        if (curStatus === 'done' || curStatus === 'failed' || curStatus === 'stopped') {
          this.forceCompleteWakeupGuards.delete(wakeupKey);
          this.pendingForceCompleteResumes.delete(wakeupKey);
        }
      }

      let baseline: { last_status: string; manual_target_status: string } | null = null;
      try {
        baseline = this.db.getTaskStatusBaseline(node.id, taskId);
      } catch {
        return;
      }

      if (!baseline) {
        try {
          this.db.setTaskStatusBaseline(node.id, taskId, curStatus, '');
        } catch {
          // ignore closed db during test teardown
        }
        continue;
      }

      if (baseline.last_status === curStatus) {
        continue;
      }

      const prevStatus = baseline.last_status;
      const wasManual = baseline.manual_target_status === curStatus;
      try {
        this.db.setTaskStatusBaseline(node.id, taskId, curStatus, '');
      } catch {
        return;
      }
      if (curStatus === 'done' || curStatus === 'failed' || curStatus === 'stopped') {
        try {
          this.db.markSessionIndexTerminalStatus(node.id, taskId, curStatus, nowIso());
        } catch {
          // ignore closed db during test teardown
        }
        const expId = String(t.exploration_id ?? t.explorationId ?? taskId).trim() || taskId;
        void this.rescueCompletedTaskDiskCredentialsQuiet(node, taskId, taskName, curStatus, expId);
      }

      if (enabledRules.length === 0) continue;

      for (const rule of enabledRules) {
        const fromMatches = rule.from_status === 'any' || rule.from_status === prevStatus;
        if (!fromMatches || rule.to_status !== curStatus) continue;
        if (rule.skip_manual_action && wasManual) continue;
        void this.dispatchStatusHookPrompt(node, taskId, taskName, prevStatus, curStatus, rule);
      }
    }
  }

  private async dispatchStatusHookPrompt(
    node: NodePublic,
    taskId: string,
    taskName: string,
    fromStatus: string,
    toStatus: string,
    rule: StatusHookRuleRecord,
  ): Promise<void> {
    const renderedPrompt = rule.prompt
      .replace(/\{task_name\}/g, taskName)
      .replace(/\{task_id\}/g, taskId)
      .replace(/\{node_name\}/g, node.name)
      .replace(/\{from_status\}/g, fromStatus)
      .replace(/\{to_status\}/g, toStatus)
      .trim();
    if (!renderedPrompt) return;
    const isTerminalHarvest = toStatus === 'done' || toStatus === 'failed' || toStatus === 'stopped';
    if (isTerminalHarvest) {
      this.markNodeHarvestInFlight(node.id, taskId, taskName);
    }

    let logRec;
    try {
      logRec = this.db.addStatusHookLog({
        rule_id: rule.id,
        rule_name: rule.name,
        node_id: node.id,
        node_name: node.name,
        task_id: taskId,
        task_name: taskName,
        from_status: fromStatus,
        to_status: toStatus,
        prompt_preview: renderedPrompt,
      });
    } catch {
      if (isTerminalHarvest) this.clearNodeHarvestInFlight(node.id, taskId);
      return;
    }

    const sleepUnref = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref();
      });

    const maxAttempts = 4;
    let sent = false;
    let lastErr = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.artexClient.sendChatMessage(node, taskId, renderedPrompt);
        sent = true;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        const isBusy = /409|processing|busy/i.test(lastErr);
        if (!isBusy || attempt === maxAttempts) break;
        try {
          this.db.updateStatusHookLog(logRec.id, { status: 'retrying', error: lastErr });
        } catch {
          if (isTerminalHarvest) this.clearNodeHarvestInFlight(node.id, taskId);
          return;
        }
        await sleepUnref(12_000 * attempt);
      }
    }

    try {
      if (!sent) {
        if (isTerminalHarvest) this.clearNodeHarvestInFlight(node.id, taskId);
        this.db.updateStatusHookLog(logRec.id, { status: 'failed', error: lastErr, completed: true });
        this.db.addLog({
          level: 'warn',
          category: 'session',
          node_id: node.id,
          node_name: node.name,
          title: `状态自动指令发送失败：${taskName} (${fromStatus} → ${toStatus})`,
          detail: lastErr,
        });
        return;
      }

      this.db.updateStatusHookLog(logRec.id, { status: 'sent', completed: true });
      this.db.addLog({
        level: 'info',
        category: 'session',
        node_id: node.id,
        node_name: node.name,
        title: `状态自动指令已下发：${taskName} (${fromStatus} → ${toStatus})`,
        detail: `[${rule.name}] ${renderedPrompt.slice(0, 160)}`,
      });
      if (toStatus === 'done') {
        void this.cacheCompletedTaskReportQuiet(node, taskId, taskName, toStatus);
      }
    } catch {
      if (isTerminalHarvest) this.clearNodeHarvestInFlight(node.id, taskId);
      return;
    }

    if (rule.auto_collect_after || isTerminalHarvest) {
      void (async () => {
        try {
          const maxPolls = Math.max(1, this.harvestHookTiming.maxPolls);
          const pollMs = Math.max(10, this.harvestHookTiming.pollIntervalMs);
          for (let poll = 0; poll < maxPolls; poll++) {
            await sleepUnref(pollMs);
            try {
              const st = await this.artexClient.getChatStatus(node, taskId);
              if (!st.running) break;
            } catch {
              break;
            }
          }
          if (rule.auto_collect_after) {
            try {
              await this.collectSessionIndex([node.id]);
              this.afterCredentialCollectHook?.([node.id]);
            } catch {
              // ignore background collect failure
            }
          }
        } finally {
          if (isTerminalHarvest) {
            this.clearNodeHarvestInFlight(node.id, taskId);
          }
        }
      })();
    }
  }

  startBatchTaskControlJob(
    items: Array<{ node_id: string; task_ids: string[] }>,
    action: 'pause' | 'resume',
  ): JobRecord {
    const validItems = items.filter((i) => i.task_ids.length > 0 && this.db.getNode(i.node_id));
    if (validItems.length === 0) throw new Error('请至少选择一个有效任务');
    const itemMap = new Map(validItems.map((i) => [i.node_id, i.task_ids]));
    const nodes = this.resolveNodes(validItems.map((i) => i.node_id));

    return this.createAndLaunch(
      'task_control',
      { action, items: validItems },
      nodes,
      () => singleStepTemplate('task_control', action === 'pause' ? '批量暂停任务' : '批量恢复任务'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'task_control', 'running');
        const taskIds = itemMap.get(node.id) || [];
        const results = await this.artexClient.controlTasksBatch(node, taskIds, action);
        for (const r of results) {
          this.log(
            jobId,
            node.id,
            `[task_control] task=${String(r.id)} ok=${String(r.ok)} status=${String(r.status || '')} ${r.error ? `err=${String(r.error)}` : ''}`,
          );
        }
        this.updateStep(jobId, node.id, steps, 'task_control', 'success', `${results.length} tasks`);
        void this.syncClusterQuiet([node.id]);
      },
    );
  }

  startLLMPoolResetJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'llm_pool_reset',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('llm_pool_reset', '重置 LLM 熔断器'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'llm_pool_reset', 'running');
        await this.artexClient.resetLLMPool(node, 0);
        let resetTaskCount = 0;
        try {
          const tasks = await this.artexClient.listTasks(node);
          const exhausted = tasks.filter((t) => {
            if (String(t.llm_failover_state || '').trim() !== 'chain_exhausted') return false;
            const rawIds = Array.isArray(t.llm_profile_ids) ? (t.llm_profile_ids as Array<number | string>) : [];
            const ids = rawIds.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0);
            return ids.length > 0;
          });
          const activeExhausted = exhausted.filter((t) => {
            const st = String(t.status || '').toLowerCase();
            return st === 'running' || st === 'paused';
          });
          const doneExhausted = exhausted
            .filter((t) => String(t.status || '').toLowerCase() === 'done')
            .sort((a, b) => Number(b.id || 0) - Number(a.id || 0))
            .slice(0, 5);
          const toReset = [...activeExhausted, ...doneExhausted];
          for (const task of toReset) {
            const taskId = String(task.id ?? '').trim();
            if (!taskId) continue;
            const ids = (task.llm_profile_ids as Array<number | string>)
              .map((x) => Number(x))
              .filter((n) => Number.isSafeInteger(n) && n > 0);
            if (ids.length === 0) continue;
            try {
              await this.updateTaskModel(node, taskId, {
                llm_profile_ids: ids,
                active_llm_profile_id: ids[0],
              });
              resetTaskCount += 1;
            } catch (taskErr) {
              this.log(
                jobId,
                node.id,
                `[llm_pool_reset] 重置任务 #${taskId} 模型链失败: ${taskErr instanceof Error ? taskErr.message : String(taskErr)}`,
              );
            }
          }
        } catch (listErr) {
          this.log(
            jobId,
            node.id,
            `[llm_pool_reset] 拉取任务列表检查 chain_exhausted 失败（已保留节点熔断重置）: ${listErr instanceof Error ? listErr.message : String(listErr)}`,
          );
        }
        this.log(
          jobId,
          node.id,
          resetTaskCount > 0
            ? `[llm_pool_reset] 已清空节点熔断并重置 ${resetTaskCount} 个 chain_exhausted 任务模型链`
            : '[llm_pool_reset] 已清空所有 LLM Profile 熔断状态',
        );
        this.updateStep(
          jobId,
          node.id,
          steps,
          'llm_pool_reset',
          'success',
          resetTaskCount > 0 ? `reset + ${resetTaskCount} tasks` : 'reset',
        );
        void this.syncClusterQuiet([node.id]);
      },
    );
  }

  private async serializeModelWrite<T>(key: string, write: () => Promise<T>): Promise<T> {
    const previous = this.modelWrites.get(key) ?? Promise.resolve();
    const pending = previous.then(write, write);
    this.modelWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.modelWrites.get(key) === pending) this.modelWrites.delete(key);
    }
  }

  updateTaskModel(
    node: NodePublic,
    taskId: string,
    payload: Parameters<ArtexClient['updateTaskLLMProfiles']>[2],
  ) {
    return this.serializeModelWrite(`task:${node.id}:${taskId}`, async () => {
      const result = await this.artexClient.updateTaskLLMProfiles(node, taskId, payload);
      const ids = Array.isArray(result.llm_profile_ids) ? result.llm_profile_ids : payload.llm_profile_ids;
      const active = Number(result.active_llm_profile_id === undefined
        ? payload.active_llm_profile_id : result.active_llm_profile_id);
      const patch = {
        llm_profile_ids: ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
        active_llm_profile_id: Number.isSafeInteger(active) && active > 0 ? active : null,
        llm_rotate: typeof result.llm_rotate === 'boolean' ? result.llm_rotate : payload.llm_rotate,
      };
      // Ignore any full snapshot that started before this successful switch.
      this.pendingSnapshots.delete(node.id);
      this.db.patchSnapshotTask(node.id, taskId, patch);
      return patch;
    });
  }

  async resolveRemoteLlmProfileIds(
    node: NodePublic,
    desiredIds: string[],
    autoSyncMissing: boolean,
    onInfo?: (msg: string) => void,
  ): Promise<number[]> {
    if (desiredIds.length === 0) return [];
    const templates = [...new Set(desiredIds)].map((id) => {
      const template = this.db.getLLMTemplate(id);
      if (!template) throw new Error(`LLM 模板不存在：${id}`);
      return template;
    });
    // Serialize lookup + creation on each node across concurrent batches, including
    // partially overlapping chains. Always resolve in the requested order.
    return this.serializeModelWrite(`profiles:${node.id}`, async () => {
      let profiles = await this.artexClient.listLLMProfiles(node);
      const find = (name: string) => profiles.find((p) => p.name.trim() === name.trim());
      const missing = templates.filter((tpl) => !find(tpl.name));
      if (autoSyncMissing && missing.length) {
        for (const tpl of missing) {
          await this.artexClient.saveLLMProfile(node, tpl);
          onInfo?.(`自动向节点补全缺少的 LLM 模型 "${tpl.name}"`);
        }
        profiles = await this.artexClient.listLLMProfiles(node);
      }
      return templates.map((tpl) => {
        const id = Number(find(tpl.name)?.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new Error(`节点缺少可用的 LLM 模型：${tpl.name}`);
        }
        return id;
      });
    });
  }

  retryDeployNode(jobId: string, nodeId: string): JobRecord {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error('任务不存在');
    if (job.kind !== 'deploy') throw new Error('仅支持对批量部署任务进行单节点断点重试');
    const node = this.db.getNode(nodeId);
    if (!node) throw new Error('节点不存在');
    const jobNode = this.db.getJobNode(jobId, nodeId);
    if (!jobNode) throw new Error('该节点不属于此部署任务');
    if (jobNode.status === 'running' || jobNode.status === 'pending') throw new Error('该节点正在部署中');
    const params = { ...job.params } as unknown as DeployParams;
    const secrets = this.db.getDeployRetrySecrets(jobId);
    params.registry_password = secrets.registry_password || '';
    params.git_token = secrets.git_token || '';
    params.shared_artex_password = secrets.shared_artex_password || '';
    if (secrets.artex_license_code) {
      params.artex_license_code = secrets.artex_license_code;
    }
    if (params.password_mode === 'shared' && !params.shared_artex_password) {
      throw new Error('旧部署任务未保存统一密码，请重新发起部署并指定密码');
    }

    const freshSteps = deployStepsTemplate();
    this.db.updateJobNode(jobId, nodeId, {
      status: 'pending',
      current_step: '',
      steps: freshSteps,
      error: '',
      finished_at: '',
      reset_log: true,
    });
    this.db.db.prepare("UPDATE jobs SET status = 'running', finished_at = '' WHERE id = ?").run(jobId);

    void this.executeJobNodes(jobId, [node], 1, (jid, n, steps) =>
      this.runDeployNode(jid, n, steps, params),
    );
    return this.db.getJob(jobId)!;
  }

  private classifyRemoteTasks(tasks: Array<Record<string, unknown>>): {
    runningCount: number;
    queuedCount: number;
    pausedCount: number;
    remoteTaskNames: string[];
    taskIds: Set<string>;
  } {
    let runningCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    const remoteTaskNames: string[] = [];
    const taskIds = new Set<string>();
    for (const t of tasks) {
      const id = String(t.id ?? t.task_id ?? '').trim();
      if (id) taskIds.add(id);
      const st = String(t.status || '').toLowerCase();
      if (st === 'running' || st === 'in_progress' || st === 'active' || st === 'created' || st === 'starting') {
        runningCount++;
      } else if (st === 'queued' || st === 'pending' || Boolean(t.queued)) {
        queuedCount++;
      } else if (st === 'paused') {
        pausedCount++;
      }
      const nm = String(t.name ?? t.task_name ?? '').trim();
      if (nm) remoteTaskNames.push(nm);
    }
    return { runningCount, queuedCount, pausedCount, remoteTaskNames, taskIds };
  }

  private recordRecentDispatchedTask(nodeId: string, remoteTaskId: string): void {
    if (!remoteTaskId || this.recentDispatchGuardTtlMs <= 0) return;
    this.recentDispatchedTasks.set(nodeId, {
      taskId: remoteTaskId,
      expiresAt: Date.now() + this.recentDispatchGuardTtlMs,
    });
  }

  private hasUnseenRecentDispatch(nodeId: string, visibleTaskIds: Set<string>): boolean {
    const rec = this.recentDispatchedTasks.get(nodeId);
    if (!rec) return false;
    if (Date.now() >= rec.expiresAt || visibleTaskIds.has(rec.taskId)) {
      this.recentDispatchedTasks.delete(nodeId);
      return false;
    }
    return true;
  }

  private async verifyNodeStillIdleBeforeCreateTask(
    node: NodePublic,
    pausedAsIdle: boolean,
    respectRecentDispatchGuard = false,
  ): Promise<{ idle: boolean; reason: string }> {
    const wakeupGuard = this.hasActiveForceCompleteWakeupGuard(node.id);
    if (wakeupGuard) return { idle: false, reason: '极速结单收尾中' };
    const harvestGuard = this.isNodeInHarvest(node.id);
    if (harvestGuard) {
      return { idle: false, reason: `旧任务收获盘点中 (${harvestGuard.taskName || `#${harvestGuard.taskId}`})` };
    }
    try {
      const liveTasks = await this.artexClient.listTasks(node);
      const { runningCount, queuedCount, pausedCount, taskIds } = this.classifyRemoteTasks(liveTasks);
      if (respectRecentDispatchGuard && this.hasUnseenRecentDispatch(node.id, taskIds)) {
        return { idle: false, reason: '刚下发任务，等待节点列表同步' };
      }
      if (runningCount > 0 || queuedCount > 0) {
        return { idle: false, reason: `节点已忙碌 (运行 ${runningCount} / 排队 ${queuedCount})` };
      }
      if (!pausedAsIdle && pausedCount > 0) {
        return { idle: false, reason: `节点存在暂停任务 (${pausedCount})` };
      }
      return { idle: true, reason: '空闲' };
    } catch (err) {
      return { idle: false, reason: `节点二次核验不可达: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async probeNodesIdleStatus(opts?: {
    node_ids?: string[];
    tag_filter?: string;
    paused_as_idle?: boolean;
    respect_recent_dispatch_guard?: boolean;
  }): Promise<NodeIdleStatus[]> {
    let candidates = this.db
      .listNodes()
      .filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);

    if (opts?.node_ids && opts.node_ids.length > 0) {
      const wanted = new Set(opts.node_ids);
      candidates = candidates.filter((n) => wanted.has(n.id));
    }
    if (opts?.tag_filter && opts.tag_filter.trim() !== '') {
      const tag = opts.tag_filter.trim().toLowerCase();
      candidates = candidates.filter((n) => n.tags.some((t) => t.toLowerCase() === tag));
    }

    const pausedAsIdle = Boolean(opts?.paused_as_idle);
    const respectRecentGuard = Boolean(opts?.respect_recent_dispatch_guard);
    const out: NodeIdleStatus[] = new Array(candidates.length);

    await runWithConcurrency(candidates, 6, async (node, idx) => {
      const inFlight = this.inFlightFileNodes.has(node.id);
      const harvestGuard = this.isNodeInHarvest(node.id);
      const wakeupGuard = this.hasActiveForceCompleteWakeupGuard(node.id);
      try {
        const tasks = await this.artexClient.listTasks(node);
        const { runningCount, queuedCount, pausedCount, remoteTaskNames, taskIds } =
          this.classifyRemoteTasks(tasks);
        const recentDispatchGuard = respectRecentGuard && this.hasUnseenRecentDispatch(node.id, taskIds);
        const nextNodeSeq = this.db.computeNextSeqForNode(node.id, remoteTaskNames);
        const isIdle =
          !inFlight &&
          !harvestGuard &&
          !wakeupGuard &&
          !recentDispatchGuard &&
          runningCount === 0 &&
          queuedCount === 0 &&
          (pausedAsIdle || pausedCount === 0);

        let reason = '空闲';
        if (inFlight) reason = '正在下发中';
        else if (recentDispatchGuard) reason = '刚下发任务，等待节点列表同步';
        else if (wakeupGuard) reason = '极速结单收尾中';
        else if (harvestGuard) reason = `旧任务收获盘点中 (${harvestGuard.taskName || `#${harvestGuard.taskId}`})`;
        else if (runningCount > 0 || queuedCount > 0) reason = `忙碌 (运行 ${runningCount} / 排队 ${queuedCount})`;
        else if (!pausedAsIdle && pausedCount > 0) reason = `存在暂停任务 (${pausedCount})`;
        else if (pausedAsIdle && pausedCount > 0) reason = `空闲 (忽略 ${pausedCount} 个暂停任务)`;
        out[idx] = {
          node_id: node.id,
          node_name: node.name,
          reachable: true,
          is_idle: isIdle,
          running_count: runningCount,
          queued_count: queuedCount,
          paused_count: pausedCount,
          total_tasks: tasks.length,
          next_seq: nextNodeSeq,
          in_flight: inFlight,
          reason,
          error: '',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        out[idx] = {
          node_id: node.id,
          node_name: node.name,
          reachable: false,
          is_idle: false,
          running_count: 0,
          queued_count: 0,
          paused_count: 0,
          total_tasks: 0,
          in_flight: inFlight,
          reason: '节点不可达',
          error: msg,
        };
      }
    });

    return out;
  }

  private enqueueDispatch<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.fileBatchQueue.then(fn);
    this.fileBatchQueue = run.catch(() => {});
    return run;
  }

  async processFileDispatchBatch(
    batchId: string,
    opts?: { respectRecentDispatchGuard?: boolean },
  ): Promise<{
    batch: FileDispatchBatchRecord;
    dispatched_now: number;
    skipped_pending: number;
    node_statuses: NodeIdleStatus[];
  }> {
    return this.enqueueDispatch(() =>
      this.runFileDispatchBatchInternal(batchId, Boolean(opts?.respectRecentDispatchGuard)),
    );
  }

  private filterScopesByGlobalBlocklist<T extends { value: string }>(
    scopes: T[],
    sourceName: string,
    nodeId: string,
    nodeName: string,
  ): T[] {
    if (scopes.length === 0) return scopes;
    const blockedMap = this.db.loadBlockedHostMap({ includePureSso: false });
    if (blockedMap.size === 0) return scopes;

    const kept: T[] = [];
    const blockedSamples: string[] = [];
    for (const sc of scopes) {
      const matched = matchBlockedHostProfileInMap(sc.value, blockedMap);
      if (matched) {
        if (blockedSamples.length < 6) {
          blockedSamples.push(`${sc.value}(${matched.category})`);
        }
        continue;
      }
      kept.push(sc);
    }
    const dropped = scopes.length - kept.length;
    if (dropped > 0) {
      this.db.addLog({
        level: 'warn',
        category: 'dispatch',
        node_id: nodeId,
        node_name: nodeName,
        title: `派发前拦截 ${dropped} 个全局蜜罐/黑名单目标 (${sourceName})`,
        detail: `已过滤目标: ${blockedSamples.join(', ')}${dropped > blockedSamples.length ? ` 等共 ${dropped} 个` : ''}`,
      });
    }
    if (kept.length === 0) {
      throw new Error(
        `全部 ${scopes.length} 个目标已命中全局蜜罐/黑名单库 (${blockedSamples.join(', ')})，跳过创建空任务`,
      );
    }
    return kept;
  }

  private async runFileDispatchBatchInternal(
    batchId: string,
    respectRecentDispatchGuard = false,
  ): Promise<{
    batch: FileDispatchBatchRecord;
    dispatched_now: number;
    skipped_pending: number;
    node_statuses: NodeIdleStatus[];
  }> {
    const batch = this.db.getFileDispatchBatch(batchId);
    if (!batch) throw new Error('文件分发批次不存在');

    const probedAt = nowIso();
    const nodeStatuses = await this.probeNodesIdleStatus({
      node_ids: batch.config.node_ids,
      tag_filter: batch.config.tag_filter,
      paused_as_idle: batch.paused_as_idle,
      respect_recent_dispatch_guard: respectRecentDispatchGuard,
    });

    const current = this.db.getFileDispatchBatch(batchId);
    if (!current) throw new Error('文件分发批次已删除');
    if (current.status !== 'active') {
      return { batch: current, dispatched_now: 0, skipped_pending: current.counts.pending, node_statuses: nodeStatuses };
    }
    const pendingItems = current.items.filter((i) => i.status === 'pending');
    const idleStatuses = this.sortIdleStatusesFairly(nodeStatuses.filter((s) => s.is_idle));
    const pairCount = Math.min(pendingItems.length, idleStatuses.length);
    const nowStr = new Date().toISOString();

    if (pairCount === 0) {
      const nextStatus = pendingItems.length === 0 && !current.counts.dispatching ? 'completed' : current.status;
      const note = current.counts.dispatching
        ? `正在分发 ${current.counts.dispatching} 个文件，另有 ${pendingItems.length} 个待发`
        : pendingItems.length
          ? `当前无空闲 ARTEX 节点，剩余 ${pendingItems.length} 个文件等待分发`
          : `全部文件已处理（成功 ${current.counts.dispatched} / 失败 ${current.counts.failed}）`;
      const updated = this.db.updateFileDispatchBatch(batchId, {
        status: nextStatus,
        last_tick_at: nowStr,
        last_note: note,
      })!;
      return {
        batch: updated,
        dispatched_now: 0,
        skipped_pending: updated.counts.pending,
        node_statuses: nodeStatuses,
      };
    }

    const pairs = Array.from({ length: pairCount }, (_, idx) => ({
      item: pendingItems[idx],
      node: this.db.getNode(idleStatuses[idx].node_id)!,
    })).filter((p) => Boolean(p.node));

    let dispatchedNow = 0;
    const touchedNodeIds: string[] = [];

    await Promise.all(
      pairs.map(async ({ item, node }, pairIdx) => {
        if (!this.db.claimFileDispatchItem(item.id, node, probedAt)) return;
        this.inFlightFileNodes.add(node.id);
        let remoteId = '';

        try {
          if (pairs.length > 1 && pairIdx > 0 && this.multiNodeDispatchStaggerMs > 0) {
            await this.sleepDispatchStagger(pairIdx * this.multiNodeDispatchStaggerMs);
          }
          const files = this.readStoredAttachmentFiles([item.attachment_id]);
          if (files.length === 0) {
            this.db.updateFileDispatchItem(item.id, {
              status: 'failed',
              error: '附件文件已丢失或被删除',
            });
            return;
          }
          const file = files[0];
          const parsed = batch.config.parse_scope_from_file !== false
            ? extractScopesFromAttachmentBuffer(item.file_name, file.buffer, batch.config.scope_mode || 'auto')
            : {
                parsed: false,
                scopes: [],
                raw_targets_count: 0,
                sample_targets: [],
                fallback_to_agent: true,
                note: '已关闭 Scope 解析，直接由 Agent 读取附件',
              };
          const fileCredentials =
            batch.config.extract_credentials_from_file !== false
              ? extractCredentialsFromBuffer(item.file_name, file.buffer)
              : [];

          const extraIds = (batch.config.template_attachment_ids || []).filter(
            (id) => Boolean(id) && id !== item.attachment_id,
          );
          const extraFiles = extraIds.length > 0 ? this.readStoredAttachmentFiles(extraIds) : [];
          const uploadFiles = [file, ...extraFiles];
          const uploaded = await this.artexClient.uploadChatFiles(
            node,
            'staging',
            `fleet-f-${batch.id.slice(0, 8)}-${item.seq}`,
            uploadFiles,
          );
          const primaryUpload = uploaded[0];
          const uploadedPath = primaryUpload?.abs || primaryUpload?.path || item.file_name;
          const baseFileName = item.file_name.replace(/\.[^.]+$/, '') || item.file_name;
          const targetAnchor = parsed.sample_targets[0] || baseFileName;

          const fillVars = (tpl: string): string =>
            tpl
              .replace(/\{file_path\}/g, uploadedPath)
              .replace(/\{filename\}/g, baseFileName)
              .replace(/\{file\}/g, item.file_name)
              .replace(/\{target\}/g, targetAnchor);

          const taskName = fillVars(batch.config.name_template || '{filename}').trim() || baseFileName;
          const useSandbox = !isV03LiteNode(node);
          let description = fillVars(
            batch.config.description_template || 'Assess targets from attachment {file}',
          ).trim();
          if (!description.includes(uploadedPath) && primaryUpload) {
            description += formatAttachmentsDescriptionBlock([primaryUpload], { sandbox: useSandbox });
          } else if (primaryUpload) {
            description = appendSandboxAttachmentHints(description, [primaryUpload], { sandbox: useSandbox });
          }
          if (uploaded.length > 1) {
            description += formatAttachmentsDescriptionBlock(uploaded.slice(1), { sandbox: useSandbox });
          }
          const goal = ensureGoalPassesArtexGate(
            fillVars(batch.config.goal_template || ''),
            uploadedPath,
            item.file_name,
          );

          let categoryId: number | null = null;
          if ((batch.config.category || '').trim()) {
            categoryId = await this.artexClient.ensureTaskCategoryId(node, batch.config.category).catch(() => null);
          }

          const llmProfileIds = await this.resolveRemoteLlmProfileIds(
            node,
            batch.config.llm_template_ids || [],
            batch.config.auto_sync_missing_llm !== false,
          );

          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (categoryId !== null) body.category_id = categoryId;
          applyNativeTaskOptions(body, batch.config);
          if (batch.config.intercept_rules.length > 0) {
            body.intercept_rules = batch.config.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
          }
          const mergedCredentials: TaskCredentialInput[] = [];
          const seenCredKeys = new Set<string>();
          for (const c of [...(batch.config.credentials || []), ...fileCredentials]) {
            const domain = (c.domain || '').trim() || targetAnchor;
            const username = (c.username || '').trim();
            const password = c.password || '';
            if (!domain || !username) continue;
            const credKey = `${domain.toLowerCase()}::${username}::${password}`;
            if (seenCredKeys.has(credKey)) continue;
            seenCredKeys.add(credKey);
            mergedCredentials.push({
              domain,
              username,
              password,
              note: (c.note || '').trim(),
            });
          }
          if (mergedCredentials.length > 0) {
            body.credentials = mergedCredentials;
          }
          if (batch.config.source_task_ids.length > 0) {
            body.source_task_ids = batch.config.source_task_ids;
          }
          if (llmProfileIds.length > 0) {
            body.llm_profile_ids = llmProfileIds;
          }

          if (parsed.scopes.length > 0) {
            parsed.scopes = this.filterScopesByGlobalBlocklist(parsed.scopes, item.file_name, node.id, node.name);
          }
          await this.taskCleanup?.prepareNodeDiskBeforeDispatch(node);
          const preflight = await this.verifyNodeStillIdleBeforeCreateTask(
            node,
            batch.paused_as_idle,
            respectRecentDispatchGuard,
          );
          if (!preflight.idle) {
            this.db.releaseClaimedFileDispatchItem(item.id);
            this.db.addLog({
              level: 'warn',
              category: 'file_watch',
              node_id: node.id,
              node_name: node.name,
              title: `跳过忙碌节点，文件回退待发队列：${item.file_name}`,
              detail: preflight.reason,
            });
            return;
          }
          const created = await this.artexClient.createTask(node, body);
          remoteId = String(created.id ?? '');
          if (!remoteId) throw new Error('节点未返回任务 ID，请核对远端任务');
          this.recordRecentDispatchedTask(node.id, remoteId);
          this.db.updateFileDispatchItem(item.id, { remote_task_id: remoteId });
          await this.mirrorAttachmentsToTaskWorkspace(node, remoteId, uploadFiles);
          const createdTs = nowIso();
          this.db.setTaskStatusBaseline(node.id, remoteId, 'running', '');
          this.db.upsertSessionIndex({
            node_id: node.id,
            task_id: remoteId,
            node_name: node.name,
            task_name: taskName,
            task_status: 'running',
            goal_preview: goal.slice(0, 200),
            main_session_count: 1,
            current_main_seg: 0,
            worker_count: 0,
            active_worker_count: 0,
            failed_worker_count: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            last_activity_seq: 0,
            last_activity_ts: createdTs,
            last_activity_summary: '任务已下发，正在初始化拆解目标…',
            last_worker: 'mainagent',
            has_pending_intercept: false,
            archived_count: 0,
            milestones: [],
            collected_at: createdTs,
            error: '',
            task_created_at: createdTs,
            task_started_at: createdTs,
            task_finished_at: '',
            runtime_seconds: 0,
            needs_human_decision: false,
          });

          let writtenScopes = 0;
          if (parsed.scopes.length > 0) {
            await runWithConcurrency(parsed.scopes, 8, async (sc) => {
              try {
                await this.artexClient.addTaskScope(node, remoteId, sc.kind, sc.value, `Parsed from ${item.file_name}`);
                writtenScopes++;
              } catch {
                // individual scope validation errors remain non-fatal; raw file is already attached
              }
            });
          }

          const scopeNote =
            parsed.scopes.length > 0
              ? `已写入 ${writtenScopes}/${parsed.scopes.length} 条 Scope`
              : parsed.note;

          this.db.updateFileDispatchItem(item.id, {
            status: 'dispatched',
            parsed_scopes_count: writtenScopes,
            parsed_scope_note: scopeNote,
            assigned_node_id: node.id,
            assigned_node_name: node.name,
            remote_task_id: remoteId,
            error: '',
            dispatched_at: new Date().toISOString(),
          });
          try {
            const canon = extractCanonicalTargetsFromBuffer(
              item.file_name,
              file.buffer,
              batch.config.scope_mode || 'auto',
              { respectSmartSheetFilter: true },
            );
            if (canon.targets.length > 0) {
              this.db.recordAssetTargets(
                canon.targets.map((t) => ({
                  target_key: t.key,
                  display_value: t.display,
                  scope_kind: t.scope_kind,
                  source_file: item.file_name,
                  batch_id: batch.id,
                  item_id: item.id,
                })),
                { ttlDays: this.assetHub?.getTtlDays() },
              );
              if (this.assetHub?.isEnabled()) {
                void this.assetHub.confirmDispatchedTargets(
                  canon.targets.map((t) => t.key),
                  {
                    batchId: batch.id,
                    sourceFile: item.file_name,
                    nodeName: node.name,
                    remoteTaskId: remoteId,
                  },
                );
              }
            }
          } catch {
            // Best-effort dedup registry recording after successful dispatch
          }
          this.db.addDispatchRecord({
            job_id: `file-batch:${batch.id}`,
            node_id: node.id,
            node_name: node.name,
            target: item.file_name,
            remote_task_id: remoteId,
            status: 'success',
            error: '',
            group_label: batch.label || '附件 1:1 分发',
            template_name: batch.template_name || '',
          });
          this.recordNodeFairDispatch(node.id, item.file_name, pairIdx === 0);
          this.db.addLog({
            level: 'info',
            category: 'file_watch',
            node_id: node.id,
            node_name: node.name,
            title: `附件分发成功：${item.file_name} → ${taskName}`,
            detail: `task_id=${remoteId || '-'} · ${scopeNote}`,
          });
          dispatchedNow++;
          touchedNodeIds.push(node.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (remoteId) {
            this.db.updateFileDispatchItem(item.id, { status: 'dispatched', remote_task_id: remoteId, error: msg });
            dispatchedNow++;
            touchedNodeIds.push(node.id);
            return;
          }
          this.db.updateFileDispatchItem(item.id, {
            status: 'failed',
            assigned_node_id: node.id,
            assigned_node_name: node.name,
            error: msg,
          });
          this.db.addDispatchRecord({
            job_id: `file-batch:${batch.id}`,
            node_id: node.id,
            node_name: node.name,
            target: item.file_name,
            remote_task_id: '',
            status: 'failed',
            error: msg,
            group_label: batch.label || '附件 1:1 分发',
            template_name: batch.template_name || '',
          });
          this.db.addLog({
            level: 'error',
            category: 'file_watch',
            node_id: node.id,
            node_name: node.name,
            title: `附件分发失败：${item.file_name}`,
            detail: msg,
          });
        } finally {
          this.inFlightFileNodes.delete(node.id);
        }
      }),
    );

    if (touchedNodeIds.length > 0) {
      void this.syncClusterQuiet(touchedNodeIds);
      void this.collectSessionIndex(touchedNodeIds).catch(() => undefined);
    }

    const refreshed = this.db.getFileDispatchBatch(batchId)!;
    const nextStatus = refreshed.status === 'active' && !refreshed.counts.pending && !refreshed.counts.dispatching
      ? 'completed' : refreshed.status;
    const summaryNote =
      nextStatus === 'completed'
        ? `全部文件已处理（成功 ${refreshed.counts.dispatched} / 失败 ${refreshed.counts.failed}）`
        : `本轮下发 ${dispatchedNow} 个，正在分发 ${refreshed.counts.dispatching} 个，剩余 ${refreshed.counts.pending} 个待发`;

    const finalBatch = this.db.updateFileDispatchBatch(batchId, {
      status: nextStatus,
      last_tick_at: new Date().toISOString(),
      last_note: summaryNote,
    })!;
    if (dispatchedNow > 0 || nextStatus === 'completed') {
      this.db.addLog({
        level: 'info',
        category: 'file_watch',
        title: `队列「${finalBatch.label || finalBatch.id.slice(0, 8)}」${nextStatus === 'completed' ? '已完成' : '本轮调度'}`,
        detail: summaryNote,
      });
    }

    return {
      batch: finalBatch,
      dispatched_now: dispatchedNow,
      skipped_pending: finalBatch.counts.pending,
      node_statuses: nodeStatuses,
    };
  }

  async tickAutoWatchFileBatches(): Promise<number> {
    if (this.autoWatchRunning) return 0;
    this.autoWatchRunning = true;
    try {
      const activeBatches = this.db
        .listFileDispatchBatches({ status: 'active' })
        .filter((b) => b.auto_watch && b.counts.pending > 0);
      if (activeBatches.length === 0) return 0;

      let totalDispatched = 0;
      for (const batch of [...activeBatches].reverse()) {
        try {
          const res = await this.processFileDispatchBatch(batch.id, { respectRecentDispatchGuard: true });
          totalDispatched += res.dispatched_now;
        } catch {
          // non-fatal per batch
        }
      }
      return totalDispatched;
    } finally {
      this.autoWatchRunning = false;
    }
  }

  async fireStackToIdleNodes(opts: {
    attachment_id?: string;
    template_id?: string;
    name?: string;
    description?: string;
    goal?: string;
    category?: string;
    node_ids?: string[];
    max_count?: number;
    use_seq_rule?: boolean;
  }): Promise<{
    dispatched: Array<{
      node_id: string;
      node_name: string;
      remote_task_id: string;
      task_name: string;
      file_name: string;
      scopes_count: number;
    }>;
    next_seq: number;
    idle_nodes_count: number;
  }> {
    return this.enqueueDispatch(() => this.fireStackToIdleNodesInternal(opts));
  }

  private async fireStackToIdleNodesInternal(opts: {
    attachment_id?: string;
    template_id?: string;
    name?: string;
    description?: string;
    goal?: string;
    category?: string;
    node_ids?: string[];
    max_count?: number;
    use_seq_rule?: boolean;
    preProbedStatuses?: NodeIdleStatus[];
  }): Promise<{
    dispatched: Array<{
      node_id: string;
      node_name: string;
      remote_task_id: string;
      task_name: string;
      file_name: string;
      scopes_count: number;
    }>;
    next_seq: number;
    idle_nodes_count: number;
  }> {
    const resolvedTemplateId = opts.template_id || this.db.listTaskTemplates()[0]?.id || undefined;
    const tpl = resolvedTemplateId ? this.db.getTaskTemplate(resolvedTemplateId) : null;
    const allLlmTpls = this.db.listLLMTemplates();
    const poolNameSet = new Set<string>(ROTATION_POOL_TEMPLATE_ORDER);
    const poolTpls = ROTATION_POOL_TEMPLATE_ORDER
      .map((name) => allLlmTpls.find((t) => t.name === name))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    const defaultLlmTpl =
      allLlmTpls.find((t) => t.is_default && !poolNameSet.has(t.name)) ||
      allLlmTpls.find((t) => t.is_default) ||
      allLlmTpls.find((t) => !poolNameSet.has(t.name));
    const fallbackLlmIds = Array.from(
      new Set([...poolTpls.map((t) => t.id), ...(defaultLlmTpl ? [defaultLlmTpl.id] : [])]),
    );
    const llmTemplateIds = tpl && tpl.llm_template_ids.length > 0 ? tpl.llm_template_ids : fallbackLlmIds;

    const nodeStatuses =
      opts.preProbedStatuses ??
      (await this.probeNodesIdleStatus({
        node_ids: opts.node_ids,
        paused_as_idle: true,
      }));
    const idleStatuses = this.sortIdleStatusesFairly(
      nodeStatuses.filter(
        (s) =>
          s.is_idle &&
          s.running_count === 0 &&
          !this.inFlightFileNodes.has(s.node_id) &&
          !this.isNodeInHarvest(s.node_id) &&
          !this.hasActiveForceCompleteWakeupGuard(s.node_id),
      ),
    );
    if (idleStatuses.length === 0) {
      throw new Error('当前无空闲（无运行中任务）的在线 ARTEX 节点');
    }

    type ResolvedSource = { attachmentId: string; fileName: string };
    const sources: ResolvedSource[] = [];
    if (!opts.attachment_id || !opts.attachment_id.trim()) {
      throw new Error('请先上传任务附件文件');
    }
    const att = this.db.getAttachment(opts.attachment_id.trim());
    if (!att) throw new Error('指定的上传附件不存在');
    sources.push({ attachmentId: att.id, fileName: att.original_name });

    const pairCount = Math.min(sources.length, idleStatuses.length);
    const dispatched: Array<{
      node_id: string;
      node_name: string;
      remote_task_id: string;
      task_name: string;
      file_name: string;
      scopes_count: number;
    }> = [];
    const touchedNodeIds: string[] = [];
    const plannedPairs: Array<{ src: ResolvedSource; status: NodeIdleStatus; node: NodePublic }> = [];
    const reservedNodeIds: string[] = [];

    try {
      for (let idx = 0; idx < pairCount; idx++) {
        const status = idleStatuses[idx];
        if (
          this.inFlightFileNodes.has(status.node_id) ||
          this.isNodeInHarvest(status.node_id) ||
          this.hasActiveForceCompleteWakeupGuard(status.node_id)
        ) {
          continue;
        }
        const node = this.db.getNode(status.node_id);
        if (!node) continue;
        const src = sources[idx];
        this.inFlightFileNodes.add(node.id);
        reservedNodeIds.push(node.id);
        plannedPairs.push({ src, status, node });
      }

      if (plannedPairs.length === 0) {
        throw new Error('当前无可用空闲节点');
      }

      let firstError: Error | null = null;
      for (let pairIdx = 0; pairIdx < plannedPairs.length; pairIdx++) {
        const { src, status, node } = plannedPairs[pairIdx];
        let taskName = '';
        try {
          if (plannedPairs.length > 1 && pairIdx > 0 && this.multiNodeDispatchStaggerMs > 0) {
            const jitterMax = Math.max(0, Math.floor(this.multiNodeDispatchStaggerMs * 0.5));
            const delayMs = this.multiNodeDispatchStaggerMs + Math.floor(Math.random() * Math.min(30_000, jitterMax));
            await this.sleepDispatchStagger(delayMs);
          }
          const files = this.readStoredAttachmentFiles([src.attachmentId]);
          if (files.length === 0) {
            throw new Error(`任务附件文件不存在 (${src.fileName})`);
          }
          let file = files[0];
          const scopeMode = tpl?.scope_mode || 'auto';
          let parsed = extractScopesFromAttachmentBuffer(src.fileName, file.buffer, scopeMode);
          const fileCredentials = extractCredentialsFromBuffer(src.fileName, file.buffer);

          if (this.assetHub?.isEnabled()) {
            const preScopeMode = this.assetHub.getMatchMode() === 'root_domain' ? 'root_domain' : 'auto';
            const preCanon = extractCanonicalTargetsFromBuffer(src.fileName, file.buffer, preScopeMode, {
              respectSmartSheetFilter: true,
            });
            if (preCanon.parsed && preCanon.targets.length > 0) {
              const preBatchId = `att-dispatch:${src.attachmentId}`;
              const preClaim = await this.assetHub.claimAcquiredTargets(
                preCanon.targets.map((t) => ({
                  target_key: t.key,
                  display_value: t.display,
                  scope_kind: t.scope_kind,
                  source_file: src.fileName,
                  batch_id: preBatchId,
                  item_id: src.attachmentId,
                })),
                { batchId: preBatchId, sourceFile: src.fileName, mode: 'claimed' },
              );
              if (preClaim.usedRemote && preClaim.conflictKeys.size > 0) {
                const freshTargets = preCanon.targets.filter((t) => !preClaim.conflictKeys.has(t.key));
                const ownerNote = formatConflictOwnersSummary(preClaim.conflictDetails.values());
                if (freshTargets.length === 0) {
                  throw new Error(`所选清单全部目标已被资产去重中心拦截 (${ownerNote || "已命中"})`);
                }
                if (freshTargets.length < preCanon.targets.length) {
                  const rebuilt = buildDeduplicatedAssetFile(src.fileName, freshTargets, fileCredentials);
                  file = { ...file, name: rebuilt.fileName, buffer: rebuilt.buffer };
                  parsed = extractScopesFromAttachmentBuffer(file.name, file.buffer, scopeMode);
                }
              }
            }
          }

          const seq = status.next_seq || this.db.computeNextSeqForNode(node.id);
          this.db.allocateNextDispatchSeq();
          const baseFileName = src.fileName.replace(/\.[^.]+$/, '') || src.fileName;
          const customName = plannedPairs.length === 1 && opts.name && opts.name.trim() ? opts.name.trim() : '';
          const rawTitle = customName || baseFileName;
          const useSeqRule = opts.use_seq_rule !== false;
          taskName = useSeqRule
            ? /^[sS]\d+(?:[-_\s:：.·]|$)/.test(rawTitle)
              ? rawTitle
              : `S${seq}-${rawTitle}`
            : rawTitle;

          const uploaded = await this.artexClient.uploadChatFiles(
            node,
            'staging',
            `fleet-s${seq}-${Date.now()}`,
            [file],
          );
          const primaryUpload = uploaded[0];
          const uploadedPath = primaryUpload?.abs || primaryUpload?.path || src.fileName;
          const targetAnchor = parsed.sample_targets[0] || baseFileName;

          const fillVars = (raw: string): string =>
            raw
              .replace(/\{file_path\}/g, uploadedPath)
              .replace(/\{filename\}/g, baseFileName)
              .replace(/\{file\}/g, src.fileName)
              .replace(/\{target\}/g, targetAnchor);

          const rawDesc =
            opts.description !== undefined
              ? opts.description
              : tpl?.description || '基于挂载的工作表附件开展安全评估与资产核查。';
          const useSandbox = !isV03LiteNode(node);
          let description = fillVars(rawDesc).trim();
          if (!description.includes(uploadedPath) && primaryUpload) {
            description += formatAttachmentsDescriptionBlock([primaryUpload], { sandbox: useSandbox });
          } else if (primaryUpload) {
            description = appendSandboxAttachmentHints(description, [primaryUpload], { sandbox: useSandbox });
          }

          const rawGoal =
            opts.goal !== undefined
              ? opts.goal
              : tpl?.goal || '对附件清单 {file_path} 中的目标执行全面安全检查，输出可验证结论与总结报告。';
          const goal = ensureGoalPassesArtexGate(fillVars(rawGoal), uploadedPath, src.fileName);

          const categoryName = (opts.category !== undefined ? opts.category : tpl?.category || '').trim();
          let categoryId: number | null = null;
          if (categoryName) {
            categoryId = await this.artexClient.ensureTaskCategoryId(node, categoryName).catch(() => null);
          }

          const llmProfileIds = await this.resolveRemoteLlmProfileIds(node, llmTemplateIds, true);
          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (categoryId !== null) body.category_id = categoryId;
          if (tpl) {
            applyNativeTaskOptions(body, tpl);
            if (tpl.intercept_rules.length > 0) {
              body.intercept_rules = tpl.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
            }
          } else {
            applyNativeTaskOptions(body, {
              timeout_seconds: 0,
              plan_heartbeat_seconds: 600,
              target_gate_mode: 'off',
              target_gate: false,
              seed_first_intent: false,
              llm_rotate: llmTemplateIds.length > 1,
              coverage_enabled: true,
            });
            body.intercept_rules = [
              { action: 'block', kind: 'fuzzy_domain', pattern: '.cn', note: '中国大陆域名 (.cn)', enabled: true },
              { action: 'block', kind: 'fuzzy_domain', pattern: '.gov', note: '政府机构站点 (.gov)', enabled: true },
              { action: 'block', kind: 'fuzzy_domain', pattern: '.gov.cn', note: '中国政府机构站点 (.gov.cn)', enabled: true },
              { action: 'block', kind: 'fuzzy_domain', pattern: '.edu', note: '教育与高校站点 (.edu)', enabled: true },
              { action: 'block', kind: 'fuzzy_domain', pattern: '.edu.cn', note: '中国教育与高校站点 (.edu.cn)', enabled: true },
            ];
          }
          const mergedCredentials: TaskCredentialInput[] = [];
          const seenCreds = new Set<string>();
          for (const c of [...(tpl?.credentials || []), ...fileCredentials]) {
            const dom = (c.domain || '').trim() || targetAnchor;
            const usr = (c.username || '').trim();
            const pwd = c.password || '';
            if (!dom || !usr) continue;
            const k = `${dom.toLowerCase()}::${usr}::${pwd}`;
            if (seenCreds.has(k)) continue;
            seenCreds.add(k);
            mergedCredentials.push({ domain: dom, username: usr, password: pwd, note: (c.note || '').trim() });
          }
          if (mergedCredentials.length > 0) body.credentials = mergedCredentials;
          if (llmProfileIds.length > 0) body.llm_profile_ids = llmProfileIds;

          if (parsed.scopes.length > 0) {
            parsed.scopes = this.filterScopesByGlobalBlocklist(parsed.scopes, src.fileName, node.id, node.name);
          }
          await this.taskCleanup?.prepareNodeDiskBeforeDispatch(node);
          const preflight = await this.verifyNodeStillIdleBeforeCreateTask(node, true);
          if (!preflight.idle) {
            throw new Error(`节点已忙碌，已取消下发 (${preflight.reason})`);
          }
          const created = await this.artexClient.createTask(node, body);
          const remoteId = String(created.id ?? '');
          if (!remoteId) throw new Error('节点未返回有效任务 ID');
          this.recordRecentDispatchedTask(node.id, remoteId);

          try {
            const stackScopeMode = this.assetHub?.getMatchMode() === 'root_domain' ? 'root_domain' : 'auto';
            const rootCanon = extractCanonicalTargetsFromBuffer(src.fileName, file.buffer, stackScopeMode, {
              respectSmartSheetFilter: true,
            });
            if (rootCanon.targets.length > 0) {
              this.db.recordAssetTargets(
                rootCanon.targets.map((t) => ({
                  target_key: t.key,
                  display_value: t.display,
                  scope_kind: t.scope_kind,
                  source_file: src.fileName,
                  batch_id: `att-dispatch:${src.attachmentId}`,
                  item_id: src.attachmentId,
                })),
                { ttlDays: this.assetHub?.getTtlDays() },
              );
              if (this.assetHub?.isEnabled()) {
                void this.assetHub.confirmDispatchedTargets(
                  rootCanon.targets.map((t) => t.key),
                  {
                    batchId: `att-dispatch:${src.attachmentId}`,
                    sourceFile: src.fileName,
                    nodeName: node.name,
                    remoteTaskId: remoteId,
                  },
                );
              }
            }
          } catch {
            // Best-effort dedup registry recording after successful dispatch
          }

          await this.mirrorAttachmentsToTaskWorkspace(node, remoteId, [file]);
          const createdTs = nowIso();
          this.db.setTaskStatusBaseline(node.id, remoteId, 'running', '');
          this.db.upsertSessionIndex({
            node_id: node.id,
            task_id: remoteId,
            node_name: node.name,
            task_name: taskName,
            task_status: 'running',
            goal_preview: goal.slice(0, 200),
            main_session_count: 1,
            current_main_seg: 0,
            worker_count: 0,
            active_worker_count: 0,
            failed_worker_count: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            last_activity_seq: 0,
            last_activity_ts: createdTs,
            last_activity_summary: '任务已下发，正在初始化拆解目标…',
            last_worker: 'mainagent',
            has_pending_intercept: false,
            archived_count: 0,
            milestones: [],
            collected_at: createdTs,
            error: '',
            task_created_at: createdTs,
            task_started_at: createdTs,
            task_finished_at: '',
            runtime_seconds: 0,
            needs_human_decision: false,
          });

          let writtenScopes = 0;
          if (parsed.scopes.length > 0) {
            await runWithConcurrency(parsed.scopes, 8, async (sc) => {
              try {
                await this.artexClient.addTaskScope(node, remoteId, sc.kind, sc.value, `Parsed from ${src.fileName}`);
                writtenScopes++;
              } catch {
                // ignore non-fatal scope duplicates
              }
            });
          }

          this.db.addDispatchRecord({
            job_id: `att:${src.attachmentId}`,
            node_id: node.id,
            node_name: node.name,
            target: src.fileName,
            remote_task_id: remoteId,
            status: 'success',
            error: '',
            group_label: taskName,
            template_name: tpl?.name || '',
          });
          this.recordNodeFairDispatch(node.id, src.fileName, pairIdx === 0);
          this.db.addLog({
            level: 'info',
            category: 'dispatch',
            node_id: node.id,
            node_name: node.name,
            title: `任务派发成功：${taskName} → ${node.name}`,
            detail: `task_id=${remoteId} file=${src.fileName} scopes=${writtenScopes}`,
          });

          dispatched.push({
            node_id: node.id,
            node_name: node.name,
            remote_task_id: remoteId,
            task_name: taskName,
            file_name: src.fileName,
            scopes_count: writtenScopes,
          });
          touchedNodeIds.push(node.id);
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          if (!firstError) firstError = e;
          this.db.addLog({
            level: 'warn',
            category: 'dispatch',
            node_id: node.id,
            node_name: node.name,
            title: `任务派发失败：${src.fileName} → ${node.name}`,
            detail: e.message,
          });
        }
      }

      if (dispatched.length === 0 && firstError) {
        throw firstError;
      }
    } finally {
      for (const nid of reservedNodeIds) {
        this.inFlightFileNodes.delete(nid);
      }
    }

    if (touchedNodeIds.length > 0) {
      void this.syncClusterQuiet(touchedNodeIds);
      void this.collectSessionIndex(touchedNodeIds).catch(() => undefined);
    }

    return {
      dispatched,
      next_seq: this.db.getDispatchSeq() + 1,
      idle_nodes_count: Math.max(0, idleStatuses.length - dispatched.length),
    };
  }
}

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { computeCredentialTagKey, mergeExtractedCredentialBatches } from '../phase3.js';
import { FleetOrchestrator } from '../deployer.js';
import { isFleetExclusiveApiPath } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import {
  buildNodeDiskCleanupScript,
  buildNodeDiskHealthScript,
  buildRemoteTaskDiskScanScript,
  isTaskStatusDeletable,
  parseRemoteTaskDiskScanOutput,
  TaskCleanupManager,
} from '../task-cleanup.js';
import { TunnelManager } from '../tunnel.js';

function createTestConfig(dir: string): FleetConfig {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  return {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-web-dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function extractBase64Python(shellCmd: string): string {
  const m = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(shellCmd);
  assert.ok(m && m[1], 'expected base64 python script');
  return Buffer.from(m[1], 'base64').toString('utf8');
}

test('isFleetExclusiveApiPath covers safe-delete and disk-health endpoints', () => {
  assert.equal(isFleetExclusiveApiPath('/api/sessions/safe-delete/preflight'), true);
  assert.equal(isFleetExclusiveApiPath('/api/sessions/safe-delete/execute'), true);
  assert.equal(isFleetExclusiveApiPath('/api/cluster/disk-health'), true);
  assert.equal(isFleetExclusiveApiPath('/api/cluster/disk-cleanup'), true);
});

test('isTaskStatusDeletable blocks active/paused tasks and allows finished ones', () => {
  for (const blocked of ['running', 'in_progress', 'active', 'created', 'starting', 'queued', 'pending', 'paused', '']) {
    assert.equal(isTaskStatusDeletable(blocked).deletable, false, `expected ${blocked} to be blocked`);
  }
  for (const ok of ['done', 'completed', 'finished', 'stopped', 'failed', 'error', 'cancelled']) {
    assert.equal(isTaskStatusDeletable(ok).deletable, true, `expected ${ok} to be deletable`);
  }
});

test('generated remote Python scripts have valid Python syntax and execute cleanly on local test dir', () => {
  const scanCmd = buildRemoteTaskDiskScanScript('/opt/artex', '15', '15');
  const healthCmd = buildNodeDiskHealthScript('/opt/artex', 2);
  const cleanupCmd = buildNodeDiskCleanupScript('/opt/artex', {
    pruneDockerImages: true,
    pruneUnusedVolumes: true,
    pruneExpiredSessions: true,
    sessionExpireDays: 3,
  });

  // Compile-check all 3 generated Python scripts using local python interpreter
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  for (const [label, cmd] of [
    ['scan', scanCmd],
    ['health', healthCmd],
    ['cleanup', cleanupCmd],
  ] as const) {
    const src = extractBase64Python(cmd);
    execFileSync(pyBin, ['-c', 'import sys; compile(sys.stdin.read(), "<gen>", "exec")'], {
      input: src,
      encoding: 'utf8',
    });
    assert.ok(src.length > 100, `${label} script should be non-empty`);
  }

  // Also execute the generated scan script FOR REAL on a temp task directory containing a leaked OpenRouter key
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pyscan-'));
  try {
    const taskSub = path.join(tmpRoot, 'data', 'tasks', '9', 'i100');
    fs.mkdirSync(taskSub, { recursive: true });
    const fakeOr = 'sk-or-' + 'v1-1111222233334444555566667777888899990000aaaabbbbccccddddeeee';
    fs.writeFileSync(path.join(taskSub, '.env'), `OPENROUTER_API_KEY=${fakeOr}\n`, 'utf8');
    // Build scan script with tmpRoot (on Windows replace backslashes for python path cleanly)
    const rawScan = extractBase64Python(scanCmd).replace('base_dir = "/opt/artex"', `base_dir = ${JSON.stringify(tmpRoot)}`).replace('task_id = "15"', 'task_id = "9"');
    const out = execFileSync(pyBin, ['-c', rawScan], { encoding: 'utf8' });
    const parsed = JSON.parse(out.trim()) as { disk_bytes: number; files_scanned: number; snippets: Array<{ file: string; text: string }> };
    assert.ok(parsed.disk_bytes > 0);
    assert.equal(parsed.files_scanned, 1);
    assert.equal(parsed.snippets.length, 1);
    assert.match(parsed.snippets[0].text, new RegExp(fakeOr));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parseRemoteTaskDiskScanOutput extracts missed keys and excludes known active/archived hashes', () => {
  const existingKey = 'sk-proj-' + 'AAAABBBBCCCCDDDDEEEEFFFF111122223333444455556666';
  const missedKey = 'sk-or-' + 'v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const knownHashes = new Set<string>([
    computeCredentialTagKey({ secret: existingKey, domain: '', username: '' }),
  ]);

  const fakeStdout = JSON.stringify({
    disk_bytes: 1_500_000_000,
    files_scanned: 42,
    snippets: [
      { file: 'tasks/7/i100/dl/.env', text: `OPENAI_API_KEY=${existingKey}\n` },
      { file: 'tasks/7/i101/dl/config.env', text: `OPENROUTER_API_KEY=${missedKey}\n` },
    ],
  });

  const parsed = parseRemoteTaskDiskScanOutput(fakeStdout, {
    nodeId: 'n1',
    nodeName: 'node-1',
    taskId: '7',
    taskName: 'S7-Old',
    knownCredHashes: knownHashes,
  });
  assert.equal(parsed.diskBytes, 1_500_000_000);
  assert.equal(parsed.filesScanned, 42);
  assert.equal(parsed.rescued.length, 1);
  assert.equal(parsed.rescued[0].secret, missedKey);
  assert.equal(parsed.rescued[0].source_file, 'tasks/7/i101/dl/config.env');
  assert.match(parsed.rescued[0].secret_masked, /^sk-or-••••••cdef$/);
});

test('safe-delete preflight & execute preserves existing credentials, rescues missed disk keys, keeps report, and protects running tasks', async () => {
  const existingOpenAi = 'sk-proj-' + 'ExistKey1111222233334444555566667777888899990000';
  const findingOnlyAnt = 'sk-ant-' + 'api03-FindingOnlyKeyAAAAABBBBBCCCCCDDDDDEEEEEFFFFF1111222233334444555566667777';
  const missedDiskOr = 'sk-or-' + 'v1-fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

  const remoteDeleteCalls: Array<{ taskId: string; body: Record<string, unknown> }> = [];

  const mockArtex = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-clean' }));
      return;
    }
    if (pathname === '/api/tasks/7' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 7, name: 'S7-Completed', status: 'done', exploration_id: 7 }));
      return;
    }
    if (pathname === '/api/tasks/15' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 15, name: 'S15-Running', status: 'running', exploration_id: 15 }));
      return;
    }
    if (pathname === '/api/tasks/7/credentials' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ credentials: [] }));
      return;
    }
    if (pathname === '/api/exploration/findings' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          findings: [
            {
              id: 501,
              task_id: 7,
              title: 'Exposed Anthropic Key',
              evidence: `ANTHROPIC_API_KEY=${findingOnlyAnt}`,
            },
          ],
        }),
      );
      return;
    }
    if (pathname === '/api/report' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/markdown' });
      res.end('# S7 Final Report\nVerified high-value findings.');
      return;
    }
    const delMatch = /^\/api\/tasks\/(\d+)$/.exec(pathname);
    if (delMatch && req.method === 'DELETE') {
      const body = await readJsonBody(req);
      remoteDeleteCalls.push({ taskId: delMatch[1], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          deleted: delMatch[1],
          files_deleted: true,
          traffic_deleted: 120,
          findings_deleted: 1,
          llm_records_deleted: 40,
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-safe-delete-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const taskCleanup = new TaskCleanupManager(db, artexClient, async (_node, command) => {
    const pySrc = extractBase64Python(command);
    if (pySrc.includes('KEY_RE')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          disk_bytes: 2_400_000_000,
          files_scanned: 128,
          snippets: [
            { file: 'tasks/7/cmd-output/out.txt', text: `OPENAI_API_KEY=${existingOpenAi}` },
            { file: 'tasks/7/i1755/dl/.env', text: `OPENROUTER_API_KEY=${missedDiskOr}` },
          ],
        }),
      };
    }
    if (pySrc.includes('docker_images_reclaimable_bytes')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          disk_total_bytes: 50_000_000_000,
          disk_used_bytes: 44_000_000_000,
          disk_avail_bytes: 6_000_000_000,
          disk_used_pct: 88.0,
          tasks_bytes: 11_000_000_000,
          tasks_dir_count: 15,
          sessions_bytes: 4_000_000_000,
          sessions_old_bytes: 2_500_000_000,
          sessions_old_count: 42,
          traffic_bytes: 1_800_000_000,
          transcripts_bytes: 800_000_000,
          docker_images_reclaimable_bytes: 11_460_000_000,
          docker_unused_volumes: ['artex_pgdata'],
          docker_unused_volumes_bytes: 131_000_000,
        }),
      };
    }
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        before_used_pct: 88.0,
        after_used_pct: 61.5,
        before_avail_bytes: 6_000_000_000,
        after_avail_bytes: 19_000_000_000,
        reclaimed_bytes: 13_000_000_000,
        docker_images_pruned: true,
        docker_volumes_removed: ['artex_pgdata'],
        expired_sessions_removed: 42,
      }),
    };
  });

  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, taskCleanup });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const node = db.createNode({
      name: '204.202.1.205',
      host: '204.202.1.205',
      ssh_port: 40351,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // Seed session_index + archived_activities + ai_tag + harvested state for Task #7, plus active Task #15
    db.upsertSessionIndex({
      node_id: node.id,
      task_id: '7',
      node_name: node.name,
      task_name: 'S7-Completed',
      task_status: 'done',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 10,
      active_worker_count: 0,
      failed_worker_count: 0,
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 10,
      last_activity_ts: new Date().toISOString(),
      last_activity_summary: '只读盘点完毕',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      archived_count: 2,
      credentials: [],
      milestones: [],
      collected_at: new Date().toISOString(),
      error: '',
    });
    db.upsertSessionIndex({
      node_id: node.id,
      task_id: '15',
      node_name: node.name,
      task_name: 'S15-Running',
      task_status: 'running',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 3,
      active_worker_count: 2,
      failed_worker_count: 0,
      input_tokens: 500,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 20,
      last_activity_ts: new Date().toISOString(),
      last_activity_summary: 'running...',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      archived_count: 0,
      credentials: [],
      milestones: [],
      collected_at: new Date().toISOString(),
      error: '',
    });
    db.upsertArchivedActivities([
      {
        node_id: node.id,
        task_id: '7',
        seq: 1,
        node_name: node.name,
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: new Date().toISOString(),
        kind: 'result',
        tool: '',
        is_error: false,
        summary: `OPENAI_API_KEY=${existingOpenAi}`,
        detail: `Found OpenAI key: ${existingOpenAi}`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: new Date().toISOString(),
      },
      {
        node_id: node.id,
        task_id: '7',
        seq: 2,
        node_name: node.name,
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: new Date().toISOString(),
        kind: 'thinking',
        tool: '',
        is_error: false,
        summary: 'noise log',
        detail: 'noise detail',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: new Date().toISOString(),
      },
    ]);
    db.upsertCredentialAiTags([
      {
        cred_key_hash: computeCredentialTagKey({ secret: existingOpenAi, domain: '', username: '' }),
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '实测付费可用',
        context_hash: 'ctx1',
        model_used: 'probe',
        models_sample: ['gpt-4o'],
        updated_at: new Date().toISOString(),
      },
    ]);
    db.markCredentialsHarvested([existingOpenAi]);

    // 1. Preflight both Task #7 (done) and Task #15 (running)
    const preRes = await fetch(`${baseUrl}/api/sessions/safe-delete/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { node_id: node.id, task_id: '7' },
          { node_id: node.id, task_id: '15' },
        ],
        scan_remote_disk: true,
      }),
    });
    assert.equal(preRes.status, 200);
    const preJson = (await preRes.json()) as {
      items: Array<{
        task_id: string;
        deletable: boolean;
        existing_credentials_count: number;
        has_task_report: boolean;
        remote_disk_bytes: number | null;
        rescued_candidates: Array<{ secret: string; cred_hash: string }>;
      }>;
      summary: { deletable_tasks: number; blocked_tasks: number; total_rescued_candidates: number };
    };
    assert.equal(preJson.summary.deletable_tasks, 1);
    assert.equal(preJson.summary.blocked_tasks, 1);
    assert.equal(preJson.summary.total_rescued_candidates, 1);

    const item7 = preJson.items.find((i) => i.task_id === '7')!;
    const item15 = preJson.items.find((i) => i.task_id === '15')!;
    assert.equal(item7.deletable, true);
    assert.equal(item7.existing_credentials_count, 2); // existingOpenAi + findingOnlyAnt
    assert.equal(item7.has_task_report, true);
    assert.equal(item7.remote_disk_bytes, 2_400_000_000);
    assert.equal(item7.rescued_candidates.length, 1);
    assert.equal(item7.rescued_candidates[0].secret, missedDiskOr);
    assert.equal(item15.deletable, false);

    // 2. Execute safe delete on both (Task #15 MUST be blocked, Task #7 MUST succeed)
    const execRes = await fetch(`${baseUrl}/api/sessions/safe-delete/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { node_id: node.id, task_id: '7' },
          { node_id: node.id, task_id: '15' },
        ],
        rescued_credentials: item7.rescued_candidates,
        delete_remote_task: true,
      }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as {
      results: Array<{ task_id: string; ok: boolean; preserved_credentials: number; rescued_saved: number; local_activities_deleted: number; report_kept: boolean }>;
      totals: { deleted: number; failed: number; preserved: number; rescued: number; activities_deleted: number };
      preserved_vault_total: number;
    };
    assert.equal(execJson.totals.deleted, 1);
    assert.equal(execJson.totals.failed, 1);
    assert.equal(execJson.totals.preserved, 2);
    assert.equal(execJson.totals.rescued, 1);
    assert.equal(execJson.totals.activities_deleted, 2);
    assert.equal(execJson.preserved_vault_total, 3);

    // Remote DELETE called ONLY for Task #7, NEVER for running Task #15
    assert.equal(remoteDeleteCalls.length, 1);
    assert.equal(remoteDeleteCalls[0].taskId, '7');
    assert.equal(remoteDeleteCalls[0].body.delete_files, true);
    assert.equal(remoteDeleteCalls[0].body.delete_assets, false);

    // Local session_index & archived_activities for Task #7 are GONE, while Task #15 & Task #7 report REMAIN
    assert.equal(db.listSessionIndex({ nodeId: node.id, taskId: '7' }).length, 0);
    assert.equal(db.countArchivedActivities(node.id, '7'), 0);
    assert.equal(db.listSessionIndex({ nodeId: node.id, taskId: '15' }).length, 1);
    assert.match(db.getTaskReport(node.id, '7')?.markdown || '', /S7 Final Report/);

    // 3. Active credential pool MUST still contain all 3 keys (existingOpenAi with paid tag + harvested, findingOnlyAnt, rescued missedDiskOr)!
    const hlRes = await fetch(`${baseUrl}/api/sessions/highlights`);
    assert.equal(hlRes.status, 200);
    const hlJson = (await hlRes.json()) as {
      credentials: Array<{ secret: string; is_harvested?: boolean; ai_tag?: { tier: string } }>;
    };
    const bySecret = new Map(hlJson.credentials.map((c) => [c.secret, c]));
    assert.ok(bySecret.has(existingOpenAi), 'existing active OpenAI key must survive task deletion');
    assert.equal(bySecret.get(existingOpenAi)?.ai_tag?.tier, 'paid');
    assert.equal(bySecret.get(existingOpenAi)?.is_harvested, true);
    assert.ok(bySecret.has(findingOnlyAnt), 'finding-only Anthropic key must survive task deletion');
    assert.ok(bySecret.has(missedDiskOr), 'rescued missed OpenRouter key must now be in active pool');

    // 4. Lookup API MUST also find preserved credentials as active
    const lookupRes = await fetch(`${baseUrl}/api/sessions/credentials/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `${existingOpenAi}\n${missedDiskOr}` }),
    });
    assert.equal(lookupRes.status, 200);
    const lookupJson = (await lookupRes.json()) as { summary: { active: number } };
    assert.equal(lookupJson.summary.active, 2);

    // 5. Dismissing a preserved credential still moves it cleanly out of active pool
    const dismissRes = await fetch(`${baseUrl}/api/sessions/credentials/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ secret: missedDiskOr }] }),
    });
    assert.equal(dismissRes.status, 200);
    const hlAfterDismiss = (await (await fetch(`${baseUrl}/api/sessions/highlights`)).json()) as {
      credentials: Array<{ secret: string }>;
    };
    assert.equal(hlAfterDismiss.credentials.some((c) => c.secret === missedDiskOr), false);

    // 6. Node disk health & cleanup APIs
    const diskRes = await fetch(`${baseUrl}/api/cluster/disk-health?session_expire_days=2`);
    assert.equal(diskRes.status, 200);
    const diskJson = (await diskRes.json()) as {
      items: Array<{ node_id: string; disk_used_pct: number; alert_level: string; docker_unused_volumes: string[] }>;
      preserved_vault_total: number;
    };
    assert.equal(diskJson.items.length, 1);
    assert.equal(diskJson.items[0].disk_used_pct, 88);
    assert.equal(diskJson.items[0].alert_level, 'critical');
    assert.deepEqual(diskJson.items[0].docker_unused_volumes, ['artex_pgdata']);
    assert.equal(diskJson.preserved_vault_total, 3);

    const cleanRes = await fetch(`${baseUrl}/api/cluster/disk-cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        node_ids: [node.id],
        prune_docker_images: true,
        prune_unused_volumes: true,
        prune_expired_sessions: true,
        session_expire_days: 2,
      }),
    });
    assert.equal(cleanRes.status, 200);
    const cleanJson = (await cleanRes.json()) as {
      results: Array<{ ok: boolean; before_used_pct: number; after_used_pct: number; reclaimed_bytes: number; expired_sessions_removed: number }>;
      totals: { ok: number; reclaimed_bytes: number };
    };
    assert.equal(cleanJson.totals.ok, 1);
    assert.equal(cleanJson.totals.reclaimed_bytes, 13_000_000_000);
    assert.equal(cleanJson.results[0].after_used_pct, 61.5);
    assert.equal(cleanJson.results[0].expired_sessions_removed, 42);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseRemoteTaskDiskScanOutput filters truncated substrings of already-known full keys', () => {
  const fullOai = `sk-proj-${'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz'.repeat(3)}TailEnd9999`;
  const truncPrefix = fullOai.slice(0, 56);
  const genuineNew = 'sk-or-' + 'v1-a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff';
  const stdout = JSON.stringify({
    disk_bytes: 1234,
    files_scanned: 2,
    snippets: [
      { file: 'transcripts/exp1-w1.jsonl', text: `truncated key=${truncPrefix} ...` },
      { file: 'tasks/1/creds.txt', text: `OPENROUTER_API_KEY=${genuineNew}` },
    ],
  });
  const parsed = parseRemoteTaskDiskScanOutput(stdout, {
    nodeId: 'n1',
    nodeName: 'node-1',
    taskId: '1',
    taskName: 'B01',
    knownCredHashes: new Set([computeCredentialTagKey({ secret: fullOai })]),
    knownFullSecrets: [fullOai],
  });
  assert.equal(parsed.rescued.length, 1);
  assert.equal(parsed.rescued[0].secret, genuineNew);
});

test('mergeExtractedCredentialBatches deduplicates cross-task credentials and preserves immutability', () => {
  const ak = 'AKIA' + 'IOSFODNN7REALKEY';
  const sk = 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYREALKEY001';
  const batch1 = [
    {
      id: 'id-1',
      source: 'session_extract' as const,
      kind: 'aws_ak',
      provider_group: 'aws' as const,
      label: 'AWS AccessKey',
      domain: '',
      username: '',
      secret: ak,
      note: '',
      context_snippet: 'ctx1',
      sources: [{ node_id: 'n1', node_name: 'N1', task_id: '1', task_name: 'T1' }],
    },
  ];
  const batch2 = [
    {
      id: 'id-2',
      source: 'session_extract' as const,
      kind: 'aws_ak',
      provider_group: 'aws' as const,
      label: 'AWS AccessKey',
      domain: '',
      username: '',
      secret: `${ak}|${sk}|us-east-1`,
      note: '',
      context_snippet: 'ctx2',
      sources: [{ node_id: 'n2', node_name: 'N2', task_id: '2', task_name: 'T2' }],
    },
  ];
  const merged = mergeExtractedCredentialBatches([batch1, batch2]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].secret, `${ak}|${sk}|us-east-1`);
  assert.equal(merged[0].sources.length, 2);
  // Original cached batch arrays must remain unmutated
  assert.equal(batch1[0].sources.length, 1);
  assert.equal(batch2[0].sources.length, 1);
});

test('FleetDB scoped credential extract signatures isolate per-task invalidations', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const sigA0 = db.getTaskCredentialExtractSignature('n1', '1');
    const sigB0 = db.getTaskCredentialExtractSignature('n1', '2');
    db.bumpCredentialExtractVersion({ nodeId: 'n1', taskId: '1' });
    assert.notEqual(db.getTaskCredentialExtractSignature('n1', '1'), sigA0);
    assert.equal(db.getTaskCredentialExtractSignature('n1', '2'), sigB0);
    db.bumpCredentialExtractVersion();
    assert.notEqual(db.getTaskCredentialExtractSignature('n1', '2'), sigB0);
  } finally {
    db.close();
  }
});

test('buildRemoteTaskDiskScanScript scans >5MB files, chunk boundaries, linked conv-*.jsonl oauth, and JQQJ99 keys', () => {
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const scanCmd = buildRemoteTaskDiskScanScript('/opt/artex', '9', '9', ['2311']);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pyscan-deep-'));
  try {
    const taskSub = path.join(tmpRoot, 'data', 'tasks', '9', 'i100');
    const transDir = path.join(tmpRoot, 'data', 'transcripts');
    fs.mkdirSync(taskSub, { recursive: true });
    fs.mkdirSync(transDir, { recursive: true });

    const boundaryKey = `sk-proj-${'BoundaryChunk9A8b7C6d5E4f'.repeat(4)}End99`;
    const tailGemKey = 'AIza' + 'SyDeepBigFile998877665544332211AaBb';
    const foundryKey = `AbCdEf1234567890GhIjKlMnJQQJ99${'GhIjKlMnOpQrStUvWxYz0123456789AaBbCc'.repeat(2)}12345678`.slice(0, 84);
    const oaAt = `sk-ant-oat01-${'A1b2C3d4E5f6G7h8I9j0'.repeat(4)}12345`;
    const oaRt = `sk-ant-ort01-${'Z9y8X7w6V5u4T3s2R1q0'.repeat(4)}67890`;
    const oauthJson = JSON.stringify({ claudeAiOauth: { accessToken: oaAt, refreshToken: oaRt } });

    // Create >5.3 MB file with one OpenAI key straddling the 2 MB chunk boundary and one Gemini key past 5.2 MB
    const chunkBoundary = 2 * 1024 * 1024;
    const fillerLine = `${'a'.repeat(1023)}\n`;
    const marker = 'OPENAI_API_KEY=';
    const part1Target = chunkBoundary - 40;
    const fillerBlock = fillerLine.repeat(Math.floor((part1Target - marker.length) / fillerLine.length));
    const padSpaces = ' '.repeat(Math.max(0, part1Target - marker.length - fillerBlock.length));
    const part1 = `${fillerBlock}${padSpaces}${marker}`;
    const midPad = fillerLine.repeat(3400); // ~3.32 MB
    const bigContent = `${part1}${boundaryKey}\n${midPad}https://generativelanguage.googleapis.com/v1beta/models?key=${tailGemKey}\n`;
    assert.ok(Buffer.byteLength(bigContent, 'utf8') > 5.2 * 1024 * 1024);
    fs.writeFileSync(path.join(taskSub, 'big_dump.log'), bigContent, 'utf8');

    fs.writeFileSync(
      path.join(taskSub, 'foundry.env'),
      `AZURE_OPENAI_ENDPOINT=https://demo-foundry.services.ai.azure.com\nAZURE_OPENAI_API_KEY=${foundryKey}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(transDir, 'conv-2311.jsonl'),
      `${JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'tool_result', content: oauthJson }] } })}\n`,
      'utf8',
    );

    const rawScan = extractBase64Python(scanCmd).replace('base_dir = "/opt/artex"', `base_dir = ${JSON.stringify(tmpRoot)}`);
    const stdout = execFileSync(pyBin, ['-c', rawScan], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const parsed = parseRemoteTaskDiskScanOutput(stdout, {
      nodeId: 'n9',
      nodeName: 'node-9',
      taskId: '9',
      taskName: 'Deep-Scan',
      knownCredHashes: new Set(),
      notePrefix: '结单自动扫盘补捞',
    });

    const rescuedSecrets = parsed.rescued.map((r) => r.secret);
    assert.ok(rescuedSecrets.includes(boundaryKey), 'chunk-straddling OpenAI key must be rescued intact');
    assert.ok(rescuedSecrets.includes(tailGemKey), '>5MB tail Gemini key must be rescued');
    assert.ok(rescuedSecrets.some((s) => s.includes(foundryKey)), 'JQQJ99 Azure Foundry key must be rescued');
    assert.ok(
      parsed.rescued.some((r) => r.kind === 'claude_oauth_json' && r.secret.includes(oaRt) && r.source_file === 'transcripts/conv-2311.jsonl'),
      'linked conv-2311.jsonl Claude OAuth JSON with refreshToken must be rescued',
    );
    assert.ok(parsed.rescued.every((r) => r.note.startsWith('结单自动扫盘补捞')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parseRemoteTaskDiskScanOutput avoids 300-byte summary truncation, drops lowercase-hex sandbox tokens, and deduplicates truncated OAuth', () => {
  const prefixPad = `${'padding_text '.repeat(22)}OPENAI_API_KEY=`;
  const longOai = `sk-proj-${'LongGenuineKeySegment9876543210AaBbCcDd'.repeat(3)}TailEnd999`;
  const hexSandbox = 'sk-proj-' + '0123456789abcdef0123456789abcdef0123456789abcdef';
  const fullAt = `sk-ant-oat01-${'M1n2B3v4C5x6Z7l8K9j0'.repeat(4)}12345`;
  const fullRt = `sk-ant-ort01-${'Q1w2E3r4T5y6U7i8O9p0'.repeat(4)}67890`;
  const truncOauth = JSON.stringify({ claudeAiOauth: { accessToken: fullAt.slice(0, 80) } });
  const fullOauth = JSON.stringify({ claudeAiOauth: { accessToken: fullAt, refreshToken: fullRt } });

  const stdout = JSON.stringify({
    disk_bytes: 2048,
    files_scanned: 3,
    snippets: [
      { file: 'tasks/2/big.txt', text: `${prefixPad}${longOai}\n` },
      { file: 'tasks/2/scan_all.out', text: `OPENAI_API_KEY=${hexSandbox} IMAGINE_ID_ENABLED=true\n` },
      { file: 'transcripts/conv-1.jsonl', text: truncOauth },
      { file: 'transcripts/conv-2.jsonl', text: fullOauth },
    ],
  });

  const parsed = parseRemoteTaskDiskScanOutput(stdout, {
    nodeId: 'n2',
    nodeName: 'node-2',
    taskId: '2',
    taskName: 'NoChop',
    knownCredHashes: new Set(),
  });
  const rescuedSecrets = parsed.rescued.map((r) => r.secret);
  assert.equal(rescuedSecrets.includes(longOai), true);
  assert.equal(rescuedSecrets.some((s) => s.startsWith('sk-proj-') && s !== longOai), false, 'must not emit chopped 300-byte prefix or hex sandbox token');
  assert.equal(rescuedSecrets.filter((s) => s.includes('claudeAiOauth')).length, 1, 'must keep only full OAuth JSON over truncated duplicate');
  assert.ok(rescuedSecrets.some((s) => s.includes(fullRt)));
});

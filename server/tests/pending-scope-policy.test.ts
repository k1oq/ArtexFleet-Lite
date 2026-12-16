import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB, normalizeInterceptAutoPolicy } from '../db.js';
import {
  buildPendingScopeApprovedMessage,
  FleetOrchestrator,
  shouldNotifyMainAgentForApprovedScopes,
} from '../deployer.js';
import { isFleetExclusiveApiPath } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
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

interface MockPendingScopeRow {
  id: number;
  task_id: number;
  kind: string;
  value: string;
  status: string;
  hits: number;
  first_seen: string;
  last_seen: string;
}

test('isFleetExclusiveApiPath treats pending-scope endpoints as Fleet exclusive', () => {
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/pending-scopes'), true);
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/pending-scope-policy'), true);
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/pending-scopes/decide'), true);
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/pending-scopes/batch-decide'), true);
  assert.equal(isFleetExclusiveApiPath('/api/nodes/n1/tasks/3/pending-scopes'), true);
});

test('FleetDB persists pending_scope_auto_policy with manual default and normalizes invalid inputs', () => {
  assert.equal(normalizeInterceptAutoPolicy(undefined), 'manual');
  assert.equal(normalizeInterceptAutoPolicy('ALLOW_ALL'), 'allow_all');
  assert.equal(normalizeInterceptAutoPolicy('deny_all'), 'deny_all');
  assert.equal(normalizeInterceptAutoPolicy('unexpected_mode'), 'manual');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pending-scope-db-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  try {
    assert.equal(db.getFleetSettings().pending_scope_auto_policy, 'manual');

    const savedAllow = db.saveFleetSettings({ pending_scope_auto_policy: 'allow_all' });
    assert.equal(savedAllow.pending_scope_auto_policy, 'allow_all');

    const savedDeny = db.saveFleetSettings({ pending_scope_auto_policy: 'deny_all' });
    assert.equal(savedDeny.pending_scope_auto_policy, 'deny_all');

    const savedInvalid = db.saveFleetSettings({
      pending_scope_auto_policy: 'invalid_policy' as 'manual',
    });
    assert.equal(savedInvalid.pending_scope_auto_policy, 'manual');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pending-scope cluster inbox, batch/task decide, and auto policy lifecycle against 0.4.8 and legacy nodes', async () => {
  let modernPendingScopes: MockPendingScopeRow[] = [
    {
      id: 54,
      task_id: 3,
      kind: 'subdomain',
      value: 'imas-chat.sea-lion.ai',
      status: 'pending',
      hits: 4,
      first_seen: '2026-12-11T04:00:00Z',
      last_seen: '2026-12-11T04:05:00Z',
    },
    {
      id: 55,
      task_id: 3,
      kind: 'root_domain',
      value: 'raoinfo.tech',
      status: 'pending',
      hits: 2,
      first_seen: '2026-12-11T04:01:00Z',
      last_seen: '2026-12-11T04:06:00Z',
    },
    {
      id: 158,
      task_id: 3,
      kind: 'root_domain',
      value: 'sea-lion.ai',
      status: 'pending',
      hits: 9,
      first_seen: '2026-12-11T04:02:00Z',
      last_seen: '2026-12-11T04:07:00Z',
    },
  ];
  const scopeDecideLog: Array<{ id: number; action: string }> = [];
  const approveAllCalls: string[] = [];

  const modernServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-modern' }));
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tasks: [
            { id: 3, name: 'S3-Scope-Task', status: 'running' },
            { id: 4, name: 'S4-Done', status: 'completed' },
          ],
        }),
      );
      return;
    }
    if (pathname === '/api/intercept/pending' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pending: [] }));
      return;
    }
    const listMatch = /^\/api\/tasks\/(\d+)\/pending-scope$/.exec(pathname);
    if (listMatch && req.method === 'GET') {
      const tid = Number(listMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: modernPendingScopes.filter((item) => item.task_id === tid) }));
      return;
    }
    const approveAllMatch = /^\/api\/tasks\/(\d+)\/pending-scope\/approve-all$/.exec(pathname);
    if (approveAllMatch && req.method === 'POST') {
      const tid = approveAllMatch[1];
      approveAllCalls.push(tid);
      const before = modernPendingScopes.length;
      modernPendingScopes = modernPendingScopes.filter((item) => String(item.task_id) !== tid);
      const approved = before - modernPendingScopes.length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ approved, failed: 0 }));
      return;
    }
    const decideMatch = /^\/api\/pending-scope\/(\d+)\/decide$/.exec(pathname);
    if (decideMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const action = String(body.action || '');
      const id = Number(decideMatch[1]);
      scopeDecideLog.push({ id, action });
      modernPendingScopes = modernPendingScopes.filter((item) => item.id !== id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id, action }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const legacyServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-legacy' }));
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [{ id: 7, name: 'S7-Legacy', status: 'running' }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => modernServer.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
  const modernAddr = modernServer.address();
  const legacyAddr = legacyServer.address();
  assert.ok(modernAddr && typeof modernAddr !== 'string');
  assert.ok(legacyAddr && typeof legacyAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pending-scope-api-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const modernNode = db.createNode({
      name: 'node-048',
      host: '127.0.0.1',
      ssh_port: 2231,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${modernAddr.port}`,
      artex_password: 'pw',
    });
    const legacyNode = db.createNode({
      name: 'node-legacy',
      host: '127.0.0.1',
      ssh_port: 2232,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${legacyAddr.port}`,
      artex_password: 'pw',
    });
    db.updateNodeRuntime(modernNode.id, { status: 'running', artex_initialized: true });
    db.updateNodeRuntime(legacyNode.id, { status: 'running', artex_initialized: true });

    db.upsertSnapshot({
      node_id: modernNode.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [
        { id: 3, name: 'S3-Scope-Task', status: 'running' },
        { id: 4, name: 'S4-Done', status: 'completed' },
      ],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    db.upsertSnapshot({
      node_id: legacyNode.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 7, name: 'S7-Legacy', status: 'running' }],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    // 1. Cluster inbox refresh fetches pending-scopes cleanly across 0.4.8 and legacy 404 nodes
    const inboxRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes?refresh=1`);
    assert.equal(inboxRes.status, 200);
    const inboxJson = (await inboxRes.json()) as {
      pending_scopes: Array<{ id: number; _node_id: string; task_id: string; value: string }>;
      pending_scope_policy: string;
    };
    assert.equal(inboxJson.pending_scope_policy, 'manual');
    assert.equal(inboxJson.pending_scopes.length, 3);
    assert.equal(inboxJson.pending_scopes[0]._node_id, modernNode.id);
    assert.equal(inboxJson.pending_scopes[0].task_id, '3');

    // 2. Per-node/per-task pending-scope endpoint (modern & legacy 404 fallback)
    const taskRes = await fetch(`${baseUrl}/api/nodes/${modernNode.id}/tasks/3/pending-scopes`);
    assert.equal(taskRes.status, 200);
    const taskJson = (await taskRes.json()) as { items: Array<{ id: number }>; policy: string };
    assert.equal(taskJson.items.length, 3);
    assert.equal(taskJson.policy, 'manual');

    const legacyTaskRes = await fetch(`${baseUrl}/api/nodes/${legacyNode.id}/tasks/7/pending-scopes`);
    assert.equal(legacyTaskRes.status, 200);
    const legacyTaskJson = (await legacyTaskRes.json()) as { items: unknown[] };
    assert.equal(legacyTaskJson.items.length, 0);

    // 3. Single item decide ('approve' & 'dismiss'), invalid action -> 400
    const badDecideRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: modernNode.id, pending_scope_id: 54, action: 'allow' }),
    });
    assert.equal(badDecideRes.status, 400);

    const approveOneRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: modernNode.id, pending_scope_id: 54, action: 'approve' }),
    });
    assert.equal(approveOneRes.status, 200);
    assert.ok(scopeDecideLog.some((e) => e.id === 54 && e.action === 'approve'));

    const dismissOneRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: modernNode.id, pending_scope_id: 55, action: 'dismiss' }),
    });
    assert.equal(dismissOneRes.status, 200);
    assert.ok(scopeDecideLog.some((e) => e.id === 55 && e.action === 'dismiss'));
    assert.equal(modernPendingScopes.length, 1);

    // 4. Batch decide: approve_all_tasks + item list dismiss
    const approveAllRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes/batch-decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approve_all_tasks: [{ node_id: modernNode.id, task_id: '3' }] }),
    });
    assert.equal(approveAllRes.status, 200);
    const approveAllJson = (await approveAllRes.json()) as { ok: boolean; decided: number; failed: number };
    assert.equal(approveAllJson.ok, true);
    assert.equal(approveAllJson.decided, 1);
    assert.equal(approveAllJson.failed, 0);
    assert.ok(approveAllCalls.includes('3'));
    assert.equal(modernPendingScopes.length, 0);

    modernPendingScopes = [
      {
        id: 60,
        task_id: 3,
        kind: 'root_domain',
        value: 'aiment.net',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:10:00Z',
        last_seen: '2026-12-11T04:10:00Z',
      },
      {
        id: 61,
        task_id: 3,
        kind: 'root_domain',
        value: 'aixstudio.kr',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:11:00Z',
        last_seen: '2026-12-11T04:11:00Z',
      },
    ];
    const batchDismissRes = await fetch(`${baseUrl}/api/intercepts/pending-scopes/batch-decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'dismiss',
        items: [
          { node_id: modernNode.id, pending_scope_id: 60 },
          { node_id: modernNode.id, pending_scope_id: 61 },
        ],
      }),
    });
    assert.equal(batchDismissRes.status, 200);
    const batchDismissJson = (await batchDismissRes.json()) as { ok: boolean; decided: number; failed: number };
    assert.equal(batchDismissJson.ok, true);
    assert.equal(batchDismissJson.decided, 2);
    assert.equal(batchDismissJson.failed, 0);
    assert.equal(modernPendingScopes.length, 0);

    // 5. Auto policy lifecycle: allow_all drain + scheduler tick, deny_all drain + tick, manual idle
    const badPolicyRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'invalid' }),
    });
    assert.equal(badPolicyRes.status, 400);

    modernPendingScopes = [
      {
        id: 70,
        task_id: 3,
        kind: 'root_domain',
        value: 'auto-allow-1.io',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:12:00Z',
        last_seen: '2026-12-11T04:12:00Z',
      },
      {
        id: 71,
        task_id: 3,
        kind: 'subdomain',
        value: 'api.auto-allow-1.io',
        status: 'pending',
        hits: 2,
        first_seen: '2026-12-11T04:12:30Z',
        last_seen: '2026-12-11T04:12:30Z',
      },
    ];
    const allowPolicyRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'allow_all' }),
    });
    assert.equal(allowPolicyRes.status, 200);
    const allowPolicyJson = (await allowPolicyRes.json()) as {
      ok: boolean;
      policy: string;
      drained_count: number;
      pending_scopes: unknown[];
    };
    assert.equal(allowPolicyJson.ok, true);
    assert.equal(allowPolicyJson.policy, 'allow_all');
    assert.equal(allowPolicyJson.drained_count, 2);
    assert.equal(allowPolicyJson.pending_scopes.length, 0);
    assert.equal(modernPendingScopes.length, 0);

    modernPendingScopes = [
      {
        id: 80,
        task_id: 3,
        kind: 'root_domain',
        value: 'tick-allow.io',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:13:00Z',
        last_seen: '2026-12-11T04:13:00Z',
      },
    ];
    const allowTickCount = await scheduler.tickPendingScopeAutoPolicy();
    assert.equal(allowTickCount, 1);
    assert.equal(modernPendingScopes.length, 0);

    // Switch to deny_all with an existing pending item -> immediate dismiss
    modernPendingScopes = [
      {
        id: 90,
        task_id: 3,
        kind: 'root_domain',
        value: 'deny-1.io',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:14:00Z',
        last_seen: '2026-12-11T04:14:00Z',
      },
    ];
    const denyPolicyRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'deny_all' }),
    });
    assert.equal(denyPolicyRes.status, 200);
    const denyPolicyJson = (await denyPolicyRes.json()) as { policy: string; drained_count: number };
    assert.equal(denyPolicyJson.policy, 'deny_all');
    assert.equal(denyPolicyJson.drained_count, 1);
    assert.ok(scopeDecideLog.some((e) => e.id === 90 && e.action === 'dismiss'));

    modernPendingScopes = [
      {
        id: 91,
        task_id: 3,
        kind: 'root_domain',
        value: 'deny-tick.io',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:15:00Z',
        last_seen: '2026-12-11T04:15:00Z',
      },
    ];
    const denyTickCount = await scheduler.tickPendingScopeAutoPolicy();
    assert.equal(denyTickCount, 1);
    assert.ok(scopeDecideLog.some((e) => e.id === 91 && e.action === 'dismiss'));
    assert.equal(modernPendingScopes.length, 0);

    // Switch back to manual -> leaves new pending items untouched
    const manualPolicyRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'manual' }),
    });
    assert.equal(manualPolicyRes.status, 200);

    modernPendingScopes = [
      {
        id: 92,
        task_id: 3,
        kind: 'root_domain',
        value: 'manual-stay.io',
        status: 'pending',
        hits: 1,
        first_seen: '2026-12-11T04:16:00Z',
        last_seen: '2026-12-11T04:16:00Z',
      },
    ];
    const manualTickCount = await scheduler.tickPendingScopeAutoPolicy();
    assert.equal(manualTickCount, 0);
    assert.equal(modernPendingScopes.length, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => modernServer.close(() => r()));
    await new Promise<void>((r) => legacyServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shouldNotifyMainAgentForApprovedScopes triggers only when Main Agent recently waited for scope approval', () => {
  const nowMs = Date.parse('2026-12-11T18:20:50Z');

  // 1) Real-world case: Main Agent called add_task_scope and got pending approval response
  assert.equal(
    shouldNotifyMainAgentForApprovedScopes(
      [
        { seq: 10, ts: '2026-12-11T18:19:50Z', kind: 'user', summary: '继续推进档1和档2' },
        {
          seq: 11,
          ts: '2026-12-11T18:20:37Z',
          kind: 'tool_use',
          tool: 'add_task_scope',
          summary: 'add_task_scope {"entries": [{"kind": "subdomain", "value": "allinoneapi.online"}]}',
        },
        {
          seq: 12,
          ts: '2026-12-11T18:20:38Z',
          kind: 'tool_result',
          tool: 'add_task_scope',
          summary: '{"added":null,"pending":[{"note":"不在现有范围内，已提交人工审批","value":"allinoneapi.online"}]}',
        },
        {
          seq: 13,
          ts: '2026-12-11T18:20:48Z',
          kind: 'result',
          summary: '已下发，请你在「待授权」里批准这 3 个域',
        },
      ],
      ['allinoneapi.online', 'litellm.mentz.net'],
      nowMs,
    ),
    true,
  );

  // 2) Passive Worker discovery: Main Agent never called add_task_scope or mentioned approval
  assert.equal(
    shouldNotifyMainAgentForApprovedScopes(
      [
        { seq: 10, ts: '2026-12-11T18:19:50Z', kind: 'user', summary: '汇报当前进度' },
        { seq: 11, ts: '2026-12-11T18:20:10Z', kind: 'result', summary: '当前已有 3 个 Worker 正常运行。' },
      ],
      ['passive-worker-discovery.example.com'],
      nowMs,
    ),
    false,
  );

  // 3) Stale add_task_scope (>30m old) should NOT trigger false wakeup
  assert.equal(
    shouldNotifyMainAgentForApprovedScopes(
      [
        {
          seq: 11,
          ts: '2026-12-11T17:10:00Z',
          kind: 'tool_use',
          tool: 'add_task_scope',
          summary: 'add_task_scope {"entries":[{"value":"old-domain.com"}]}',
        },
      ],
      ['old-domain.com'],
      nowMs,
    ),
    false,
  );

  // 4) After our own wakeup user message arrived and Main Agent replied normally, should NOT re-trigger
  assert.equal(
    shouldNotifyMainAgentForApprovedScopes(
      [
        {
          seq: 11,
          ts: '2026-12-11T18:20:37Z',
          kind: 'tool_use',
          tool: 'add_task_scope',
          summary: 'add_task_scope {"entries":[{"value":"allinoneapi.online"}]}',
        },
        {
          seq: 20,
          ts: '2026-12-11T18:20:52Z',
          kind: 'user',
          summary: buildPendingScopeApprovedMessage(['allinoneapi.online']),
        },
        {
          seq: 21,
          ts: '2026-12-11T18:20:58Z',
          kind: 'result',
          summary: '已补发意图 #5809，worker 在跑。',
        },
      ],
      ['allinoneapi.online'],
      nowMs,
    ),
    false,
  );

  // 5) Text-only fallback when Main Agent asks user to approve a domain
  assert.equal(
    shouldNotifyMainAgentForApprovedScopes(
      [
        {
          seq: 30,
          ts: '2026-12-11T18:20:45Z',
          kind: 'result',
          summary: '请你在待授权中批准 api.itgsoftware.com，批准后我会马上补发意图。',
        },
      ],
      ['api.itgsoftware.com'],
      nowMs,
    ),
    true,
  );
});

test('pending-scope auto-approval waits for busy Main Agent to finish, wakes it once, skips passive hits, and respects toggle', async () => {
  let pendingScopes: MockPendingScopeRow[] = [
    {
      id: 219,
      task_id: 15,
      kind: 'subdomain',
      value: 'allinoneapi.online',
      status: 'pending',
      hits: 1,
      first_seen: new Date().toISOString(),
      last_seen: new Date().toISOString(),
    },
    {
      id: 220,
      task_id: 15,
      kind: 'subdomain',
      value: 'litellm.mentz.net',
      status: 'pending',
      hits: 1,
      first_seen: new Date().toISOString(),
      last_seen: new Date().toISOString(),
    },
  ];

  // Simulate exact race: chat is still running on first 2 status checks, then finishes
  let chatStatusChecks = 0;
  let mainActivities: Array<Record<string, unknown>> = [
    { seq: 100, ts: new Date().toISOString(), kind: 'user', summary: '继续推进档1和档2' },
    {
      seq: 101,
      ts: new Date().toISOString(),
      kind: 'tool_use',
      tool: 'add_task_scope',
      summary: 'add_task_scope {"entries":[{"value":"allinoneapi.online"},{"value":"litellm.mentz.net"}]}',
    },
    {
      seq: 102,
      ts: new Date().toISOString(),
      kind: 'tool_result',
      tool: 'add_task_scope',
      summary: '{"added":null,"pending":[{"note":"不在现有范围内，已提交人工审批","value":"allinoneapi.online"}]}',
    },
    {
      seq: 103,
      ts: new Date().toISOString(),
      kind: 'result',
      summary: '已下发，请你在「待授权」里批准这两个域。',
    },
  ];
  const sentChatMessages: Array<{ taskId: string; message: string }> = [];

  const mockArtex = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-notify' }));
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [{ id: 15, name: 'S16-B14', status: 'running' }] }));
      return;
    }
    if (pathname === '/api/tasks/15' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 15, name: 'S16-B14', status: 'running' }));
      return;
    }
    if (pathname === '/api/tasks/15/pending-scope' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: pendingScopes }));
      return;
    }
    if (pathname === '/api/tasks/15/pending-scope/approve-all' && req.method === 'POST') {
      const approved = pendingScopes.length;
      pendingScopes = [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ approved, failed: 0 }));
      return;
    }
    if (pathname === '/api/tasks/15/chat/status' && req.method === 'GET') {
      chatStatusChecks++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: chatStatusChecks <= 2 }));
      return;
    }
    if (pathname === '/api/exploration/activity/history' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: mainActivities, has_more: false, earliest_cursor: 0 }));
      return;
    }
    if (pathname === '/api/chat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      sentChatMessages.push({
        taskId: url.searchParams.get('task') || '',
        message: String(body.message || ''),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'ok', mode: 'task' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const addr = mockArtex.address();
  assert.ok(addr && typeof addr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pending-scope-notify-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setPendingScopeNotifyTiming({ settleMs: 15, busyRetryMs: 15, maxBusyRetries: 5 });
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const node = db.createNode({
      name: 'node-205-sim',
      host: '127.0.0.1',
      ssh_port: 2299,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${addr.port}`,
      artex_password: 'pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // Default auto_notify_agent is enabled (true)
    assert.equal(db.getFleetSettings().pending_scope_auto_notify_agent, true);

    const switchRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'allow_all' }),
    });
    assert.equal(switchRes.status, 200);

    // Wait for settle + 2 busy retries + chat send
    for (let i = 0; i < 30 && sentChatMessages.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(chatStatusChecks >= 3, true, 'should wait until chat/status reports running=false');
    assert.equal(sentChatMessages.length, 1);
    assert.equal(sentChatMessages[0].taskId, '15');
    assert.match(sentChatMessages[0].message, /\[ArtexFleet 自动审批通知\]/);
    assert.match(sentChatMessages[0].message, /allinoneapi\.online/);
    assert.match(sentChatMessages[0].message, /litellm\.mentz\.net/);

    const summary = scheduler.getPendingScopeAutoPolicySummary();
    assert.equal(summary.auto_notify_agent, true);
    assert.equal(summary.auto_notified_count, 1);
    assert.ok(summary.last_notified_at);

    // Dedup: re-approving the exact same domain within TTL should NOT send a second message
    pendingScopes = [
      {
        id: 221,
        task_id: 15,
        kind: 'subdomain',
        value: 'allinoneapi.online',
        status: 'pending',
        hits: 1,
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
      },
    ];
    await scheduler.tickPendingScopeAutoPolicy();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentChatMessages.length, 1);

    // Passive Worker discovery (Main Agent history does NOT mention add_task_scope/approval) -> skip!
    mainActivities = [
      { seq: 200, ts: new Date().toISOString(), kind: 'user', summary: '汇报进展' },
      { seq: 201, ts: new Date().toISOString(), kind: 'result', summary: '正常推进中' },
    ];
    pendingScopes = [
      {
        id: 222,
        task_id: 15,
        kind: 'subdomain',
        value: 'passive-hit.example.org',
        status: 'pending',
        hits: 1,
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
      },
    ];
    await scheduler.tickPendingScopeAutoPolicy();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentChatMessages.length, 1, 'passive worker discovery should not wake Main Agent');

    // Toggle auto_notify_agent off via API -> persists and skips even when Main Agent called add_task_scope
    const toggleOffRes = await fetch(`${baseUrl}/api/intercepts/pending-scope-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_notify_agent: false }),
    });
    assert.equal(toggleOffRes.status, 200);
    const toggleOffJson = (await toggleOffRes.json()) as { policy: string; auto_notify_agent: boolean };
    assert.equal(toggleOffJson.policy, 'allow_all');
    assert.equal(toggleOffJson.auto_notify_agent, false);
    assert.equal(db.getFleetSettings().pending_scope_auto_notify_agent, false);

    mainActivities = [
      {
        seq: 300,
        ts: new Date().toISOString(),
        kind: 'tool_use',
        tool: 'add_task_scope',
        summary: 'add_task_scope {"entries":[{"value":"suppressed.example.net"}]}',
      },
    ];
    pendingScopes = [
      {
        id: 223,
        task_id: 15,
        kind: 'subdomain',
        value: 'suppressed.example.net',
        status: 'pending',
        hits: 1,
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
      },
    ];
    await scheduler.tickPendingScopeAutoPolicy();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentChatMessages.length, 1, 'disabled toggle must suppress Main Agent notifications');
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

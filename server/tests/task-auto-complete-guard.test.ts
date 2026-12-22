import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import {
  DEFAULT_TASK_AUTO_COMPLETE_GUARD,
  FleetDB,
  normalizeTaskAutoCompleteGuard,
} from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';

function createTestConfig(dir: string): FleetConfig {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bundles'), { recursive: true });
  return {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-web-dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    bundlesDir: path.join(dir, 'bundles'),
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'autumn27/artex',
    defaultGitRepo: 'https://github.com/Hinln/ARTEX.git',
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

test('FleetDB & /api/settings/fleet persist and normalize task_auto_complete_guard', async () => {
  assert.deepEqual(normalizeTaskAutoCompleteGuard(undefined), DEFAULT_TASK_AUTO_COMPLETE_GUARD);
  assert.deepEqual(
    normalizeTaskAutoCompleteGuard({
      enabled: false,
      max_runtime_hours: -2,
      stall_minutes: 3,
      stall_min_runtime_hours: 100,
      skip_active_chat_minutes: 999,
      zero_yield_hours: 0.2,
    }),
    {
      enabled: false,
      max_runtime_hours: 0,
      stall_minutes: 10,
      stall_min_runtime_hours: 24,
      skip_active_chat_minutes: 120,
      zero_yield_hours: 0.5,
    },
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-guard-settings-'));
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
    const getInit = await fetch(`${baseUrl}/api/settings/fleet`);
    assert.equal(getInit.status, 200);
    const initJson = (await getInit.json()) as {
      settings: { task_auto_complete_guard?: typeof DEFAULT_TASK_AUTO_COMPLETE_GUARD };
      auto_sync: { task_guard?: typeof DEFAULT_TASK_AUTO_COMPLETE_GUARD & { auto_completed_count: number } };
    };
    assert.deepEqual(initJson.settings.task_auto_complete_guard, DEFAULT_TASK_AUTO_COMPLETE_GUARD);
    assert.equal(initJson.auto_sync.task_guard?.max_runtime_hours, 8);
    assert.equal(initJson.auto_sync.task_guard?.auto_completed_count, 0);

    const putRes = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task_auto_complete_guard: {
          max_runtime_hours: 6,
          stall_minutes: 45,
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as {
      settings: { task_auto_complete_guard: typeof DEFAULT_TASK_AUTO_COMPLETE_GUARD };
      auto_sync: { task_guard: typeof DEFAULT_TASK_AUTO_COMPLETE_GUARD };
    };
    assert.deepEqual(putJson.settings.task_auto_complete_guard, {
      enabled: true,
      max_runtime_hours: 6,
      stall_minutes: 45,
      stall_min_runtime_hours: 2,
      skip_active_chat_minutes: 15,
      zero_yield_hours: 0,
    });
    assert.equal(putJson.auto_sync.task_guard.max_runtime_hours, 6);
    assert.equal(putJson.auto_sync.task_guard.stall_minutes, 45);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AutoSyncScheduler task guard completes max-runtime, stalled, and hung-zombie tasks while protecting active chat and healthy workers', async () => {
  const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const unixAgo = (minutes: number) => Math.floor((nowMs - minutes * 60_000) / 1000);

  const taskStates: Record<string, string> = {
    '1': 'running', // hits 8h max runtime (9h old, active 5m ago, no human chat)
    '2': 'running', // hits 8h max runtime BUT active chat -> deferred until chat becomes idle
    '3': 'running', // zombie goals_met === goals_total (3h old, 15m idle, hung planner requires pause->resume)
    '4': 'running', // healthy active task (4h old, worker active 3m ago) -> must stay running
    '5': 'running', // stalled idle task (3.5h old, in_flight=0, 75m idle) -> auto-completes
  };
  const chatRunningByTask: Record<string, boolean> = {
    '1': false,
    '2': true,
    '3': false,
    '4': false,
    '5': false,
  };
  const inFlightByTask: Record<string, number> = {
    '1': 1,
    '2': 0,
    '3': 0,
    '4': 2,
    '5': 0,
  };
  const lastActUnixByTask: Record<string, number> = {
    '1': unixAgo(5),
    '2': unixAgo(12),
    '3': unixAgo(15),
    '4': unixAgo(3),
    '5': unixAgo(75),
  };
  const createdUnixByTask: Record<string, number> = {
    '1': unixAgo(9 * 60),
    '2': unixAgo(9.5 * 60),
    '3': unixAgo(3 * 60),
    '4': unixAgo(4 * 60),
    '5': unixAgo(3.5 * 60),
  };
  const hungPlannerTasks = new Set(['3']);
  const goalsByTask: Record<string, Array<{ id: number; state: string; text: string }>> = {
    '1': [
      { id: 101, state: 'met', text: 'goal 1' },
      { id: 102, state: 'open', text: 'long tail open' },
    ],
    '2': [{ id: 201, state: 'open', text: 'chat active open' }],
    '3': [
      { id: 301, state: 'met', text: 'already met 1' },
      { id: 302, state: 'met', text: 'already met 2' },
    ],
    '4': [{ id: 401, state: 'open', text: 'active open' }],
    '5': [
      { id: 501, state: 'met', text: 'met 1' },
      { id: 502, state: 'open', text: 'stalled open' },
    ],
  };
  const taskControlCalls: Array<{ taskId: string; action: unknown }> = [];
  const chatMessages: Array<{ taskId: string; message: string }> = [];

  const maybeCompleteTask = (tid: string) => {
    const goals = goalsByTask[tid] || [];
    if (!goals.some((g) => g.state === 'open') && taskStates[tid] !== 'paused' && !hungPlannerTasks.has(tid)) {
      taskStates[tid] = 'done';
    }
  };

  const mockArtex = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-guard' }));
      return;
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.keys(taskStates).map((id) => ({
            id: Number(id),
            name: `Task-${id}`,
            status: taskStates[id],
            created_unix: createdUnixByTask[id],
            last_activity_unix: lastActUnixByTask[id],
            goals_total: goalsByTask[id].length,
            goals_met: goalsByTask[id].filter((g) => g.state === 'met').length,
            in_flight: inFlightByTask[id],
          })),
        ),
      );
      return;
    }

    const mTaskGet = pathname.match(/^\/api\/tasks\/(\d+)$/);
    if (mTaskGet && req.method === 'GET') {
      const tid = mTaskGet[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: Number(tid),
          name: `Task-${tid}`,
          status: taskStates[tid],
          paused: taskStates[tid] === 'paused',
          created_unix: createdUnixByTask[tid],
          last_activity_unix: lastActUnixByTask[tid],
          goals_total: goalsByTask[tid].length,
          goals_met: goalsByTask[tid].filter((g) => g.state === 'met').length,
          in_flight: inFlightByTask[tid],
        }),
      );
      return;
    }

    const mChatStatus = pathname.match(/^\/api\/tasks\/(\d+)\/chat\/status$/);
    if (mChatStatus && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: Boolean(chatRunningByTask[mChatStatus[1]]) }));
      return;
    }

    const mGoalsGet = pathname.match(/^\/api\/tasks\/(\d+)\/goals$/);
    if (mGoalsGet && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goals: goalsByTask[mGoalsGet[1]] || [] }));
      return;
    }

    const mGoalDel = pathname.match(/^\/api\/tasks\/(\d+)\/goals\/(\d+)$/);
    if (mGoalDel && req.method === 'DELETE') {
      const tid = mGoalDel[1];
      const gid = Number(mGoalDel[2]);
      goalsByTask[tid] = (goalsByTask[tid] || []).filter((g) => g.id !== gid);
      maybeCompleteTask(tid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const mConstraint = pathname.match(/^\/api\/tasks\/(\d+)\/constraints$/);
    if (mConstraint && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 99 }));
      return;
    }

    const mTaskCtrl = pathname.match(/^\/api\/tasks\/(\d+)\/control$/);
    if (mTaskCtrl && req.method === 'POST') {
      const tid = mTaskCtrl[1];
      const body = await readJsonBody(req);
      taskControlCalls.push({ taskId: tid, action: body.action });
      if (body.action === 'pause') {
        taskStates[tid] = 'paused';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paused' }));
        return;
      }
      if (body.action === 'resume') {
        hungPlannerTasks.delete(tid);
        taskStates[tid] = 'running';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'running' }));
        maybeCompleteTask(tid);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: taskStates[tid] }));
      return;
    }

    const mIntentCtrl = pathname.match(/^\/api\/tasks\/(\d+)\/intents\/(\d+)\/control$/);
    if (mIntentCtrl && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/api/exploration/intents' && req.method === 'GET') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const items =
        tid === '1'
          ? [{ id: 1001, state: 'running' }]
          : tid === '4'
            ? [{ id: 4001, state: 'running' }]
            : [{ id: 9001, state: 'done' }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items, has_more: false }));
      return;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const body = await readJsonBody(req);
      chatMessages.push({ taskId: tid, message: String(body.message || '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'hook ok', mode: 'sync' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-task-guard-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);

  try {
    const node = db.createNode({
      name: 'node-guard-1',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'pw',
    });

    const seedSnapshot = (tsMs: number) => {
      db.upsertSnapshot({
        node_id: node.id,
        synced_at: new Date(tsMs).toISOString(),
        stats: {},
        tasks: Object.keys(taskStates).map((id) => ({
          id: Number(id),
          name: `Task-${id}`,
          status: taskStates[id],
          created_unix: createdUnixByTask[id],
          last_activity_unix: lastActUnixByTask[id],
          goals_total: goalsByTask[id].length,
          goals_met: goalsByTask[id].filter((g) => g.state === 'met').length,
          in_flight: inFlightByTask[id],
        })),
        findings: [],
        finding_stats: {},
        pending_intercepts: [],
        token_usage: {},
        llm_pool: {},
        sync_error: '',
      });
    };

    for (const id of ['1', '2', '3', '4', '5']) {
      db.setTaskStatusBaseline(node.id, id, 'running', '');
    }
    // Task 4 has fresh worker activity; Task 5 had no recent activity.
    db.upsertArchivedActivities([
      {
        node_id: node.id,
        task_id: '4',
        seq: 10,
        node_name: node.name,
        session_key: 'intent:4001',
        intent_id: '4001',
        worker: 'work#1',
        main_seg: 0,
        ts: isoAgo(3),
        kind: 'text',
        tool: '',
        is_error: false,
        summary: 'worker actively testing',
        detail: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: isoAgo(3),
      },
      {
        node_id: node.id,
        task_id: '2',
        seq: 20,
        node_name: node.name,
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: isoAgo(5),
        kind: 'result',
        tool: '',
        is_error: false,
        summary: 'answering user question',
        detail: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: isoAgo(5),
      },
    ]);

    seedSnapshot(nowMs);

    // Tick 1: hits cap (TASK_GUARD_MAX_PER_TICK = 3) for Tasks 1, 3, and 5!
    // Task 2 is skipped due to chatRunningByTask['2'] === true; Task 4 is healthy!
    const count1 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(count1, 3);
    assert.equal(taskStates['1'], 'done');
    assert.equal(taskStates['2'], 'running');
    assert.equal(taskStates['3'], 'done');
    assert.equal(taskStates['4'], 'running');
    assert.equal(taskStates['5'], 'done');

    // Task 3 specifically used pause -> resume wakeup because planner was hung with 0 open goals
    assert.deepEqual(
      taskControlCalls.filter((c) => c.taskId === '3').map((c) => c.action),
      ['pause', 'resume'],
    );

    // Harvest hooks fired for Tasks 1, 3, 5
    for (let i = 0; i < 40; i++) {
      const hookIds = new Set(db.listStatusHookLogs(20).filter((l) => l.status === 'sent').map((l) => l.task_id));
      if (hookIds.has('1') && hookIds.has('3') && hookIds.has('5')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const sentHooks = new Set(db.listStatusHookLogs(20).filter((l) => l.status === 'sent').map((l) => l.task_id));
    assert.deepEqual([...sentHooks].sort(), ['1', '3', '5']);

    // Guard audit logs written
    const guardLogs = db.listLogs({ category: 'system', limit: 20 }).events.filter((e) => e.title.startsWith('自动守卫极速结单'));
    assert.equal(guardLogs.length, 3);

    // Tick 2 at +6 min: chat_running is now false on Task 2, BUT mainagent spoke 11 min ago (< 15 min) -> STILL protected!
    chatRunningByTask['2'] = false;
    seedSnapshot(nowMs + 6 * 60_000);
    const count2 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs: nowMs + 6 * 60_000 });
    assert.equal(count2, 0);
    assert.equal(taskStates['2'], 'running');

    // Update Task 4 activity so it stays healthy at +20 min
    lastActUnixByTask['4'] = Math.floor((nowMs + 18 * 60_000) / 1000);
    seedSnapshot(nowMs + 20 * 60_000);

    // Tick 3 at +20 min: Task 2 chat has now been idle for 25 min (>= 15m) -> Task 2 auto-completes! Task 4 stays healthy!
    const count3 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs: nowMs + 20 * 60_000 });
    assert.equal(count3, 1);
    assert.equal(taskStates['2'], 'done');
    assert.equal(taskStates['4'], 'running');

    // Immediate Tick 4 at +20m 5s with snapshot still showing running would be blocked by 15m cooldown (if state hadn't changed):
    taskStates['2'] = 'running';
    seedSnapshot(nowMs + 20 * 60_000 + 5_000);
    const count4 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs: nowMs + 20 * 60_000 + 5_000 });
    assert.equal(count4, 0);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AutoSyncScheduler self-heals guard-stranded paused tasks on next tick while leaving manually paused tasks untouched', async () => {
  const nowMs = Date.UTC(2026, 11, 12, 6, 0, 0);
  const unixAgo = (minutes: number) => Math.floor((nowMs - minutes * 60_000) / 1000);

  const taskStates: Record<string, string> = {
    '10': 'running', // hits 12h max runtime; wakeup fails resume on tick 1 -> stranded in paused -> self-heals on tick 2!
    '11': 'paused',  // manually paused by operator -> must NEVER be touched by guard!
  };
  const hungPlannerTasks = new Set(['10']);
  const goalsByTask: Record<string, Array<{ id: number; state: string; text: string }>> = {
    '10': [{ id: 1001, state: 'open', text: 'open 10' }],
    '11': [{ id: 1101, state: 'open', text: 'manual paused open 11' }],
  };
  let blockResumeFor10 = true;

  const maybeComplete = (tid: string) => {
    const goals = goalsByTask[tid] || [];
    if (!goals.some((g) => g.state === 'open') && taskStates[tid] !== 'paused' && !hungPlannerTasks.has(tid)) {
      taskStates[tid] = 'done';
    }
  };

  const mockArtex = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-self-heal' }));
      return;
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.keys(taskStates).map((id) => ({
            id: Number(id),
            name: `Task-${id}`,
            status: taskStates[id],
            paused: taskStates[id] === 'paused',
            created_unix: unixAgo(13 * 60),
            last_activity_unix: unixAgo(5),
            goals_total: goalsByTask[id].length,
            goals_met: 0,
            in_flight: 0,
          })),
        ),
      );
      return;
    }

    const mTaskGet = pathname.match(/^\/api\/tasks\/(\d+)$/);
    if (mTaskGet && req.method === 'GET') {
      const tid = mTaskGet[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: Number(tid),
          name: `Task-${tid}`,
          status: taskStates[tid],
          paused: taskStates[tid] === 'paused',
          created_unix: unixAgo(13 * 60),
          last_activity_unix: unixAgo(5),
          goals_total: goalsByTask[tid].length,
          goals_met: 0,
          in_flight: 0,
        }),
      );
      return;
    }

    const mChatStatus = pathname.match(/^\/api\/tasks\/(\d+)\/chat\/status$/);
    if (mChatStatus && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: false }));
      return;
    }

    const mGoalsGet = pathname.match(/^\/api\/tasks\/(\d+)\/goals$/);
    if (mGoalsGet && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goals: goalsByTask[mGoalsGet[1]] || [] }));
      return;
    }

    const mGoalDel = pathname.match(/^\/api\/tasks\/(\d+)\/goals\/(\d+)$/);
    if (mGoalDel && req.method === 'DELETE') {
      const tid = mGoalDel[1];
      const gid = Number(mGoalDel[2]);
      goalsByTask[tid] = (goalsByTask[tid] || []).filter((g) => g.id !== gid);
      maybeComplete(tid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const mConstraint = pathname.match(/^\/api\/tasks\/(\d+)\/constraints$/);
    if (mConstraint && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 888 }));
      return;
    }

    if (pathname === '/api/exploration/intents' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [], has_more: false }));
      return;
    }

    const mTaskCtrl = pathname.match(/^\/api\/tasks\/(\d+)\/control$/);
    if (mTaskCtrl && req.method === 'POST') {
      const tid = mTaskCtrl[1];
      const body = await readJsonBody(req);
      if (body.action === 'pause') {
        taskStates[tid] = 'paused';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paused' }));
        return;
      }
      if (body.action === 'resume') {
        if (tid === '10' && blockResumeFor10) {
          req.socket.destroy();
          return;
        }
        hungPlannerTasks.delete(tid);
        taskStates[tid] = 'running';
        maybeComplete(tid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: taskStates[tid] }));
        return;
      }
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'harvest ok', mode: 'sync' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-task-guard-selfheal-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [15],
    postPauseDelayMs: 15,
    resumeRetryDelaysMs: [20],
    postResumePollMs: [15],
    delayedCheckMs: [],
  });
  const scheduler = new AutoSyncScheduler(db, orchestrator);

  try {
    const node = db.createNode({
      name: 'node-selfheal',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(node.id, '10', 'running', '');
    db.setTaskStatusBaseline(node.id, '11', 'paused', 'paused');

    const seedSnapshot = (tsMs: number) => {
      db.upsertSnapshot({
        node_id: node.id,
        synced_at: new Date(tsMs).toISOString(),
        stats: {},
        tasks: Object.keys(taskStates).map((id) => ({
          id: Number(id),
          name: `Task-${id}`,
          status: taskStates[id],
          paused: taskStates[id] === 'paused',
          created_unix: unixAgo(13 * 60),
          last_activity_unix: unixAgo(5),
          goals_total: goalsByTask[id].length,
          goals_met: 0,
          in_flight: 0,
        })),
        findings: [],
        finding_stats: {},
        pending_intercepts: [],
        token_usage: {},
        llm_pool: {},
        sync_error: '',
      });
    };

    seedSnapshot(nowMs);

    // Tick 1: Task 10 wakeup fails resume -> left stranded in paused, queued for self-heal. Task 11 stays paused.
    const c1 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(c1, 1);
    assert.equal(taskStates['10'], 'paused');
    assert.equal(taskStates['11'], 'paused');

    // Sync observes Task 10 in paused right before Tick 2 -> MUST NOT fire hook-running-to-paused!
    orchestrator.evaluateTaskStatusTransitions(node, [
      { id: 10, name: 'Task-10', status: 'paused', paused: true },
      { id: 11, name: 'Task-11', status: 'paused', paused: true },
    ]);
    assert.equal(
      db.listStatusHookLogs(20).filter((l) => l.rule_id === 'hook-running-to-paused').length,
      0,
    );

    // Network recovers before Tick 2 (only 2 minutes later — bypasses 15m cooldown to self-heal!).
    blockResumeFor10 = false;
    seedSnapshot(nowMs + 2 * 60_000);
    const c2 = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs: nowMs + 2 * 60_000 });
    assert.equal(c2, 1);
    assert.equal(taskStates['10'], 'done');
    assert.equal(taskStates['11'], 'paused');

    for (let i = 0; i < 40; i++) {
      if (db.listStatusHookLogs(20).some((l) => l.task_id === '10' && l.rule_id === 'hook-running-to-done' && l.status === 'sent')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const hooks10 = db.listStatusHookLogs(20).filter((l) => l.task_id === '10');
    assert.equal(hooks10.length, 1);
    assert.equal(hooks10[0].rule_id, 'hook-running-to-done');
    assert.equal(hooks10[0].status, 'sent');
    const healLogs = db
      .listLogs({ category: 'system', limit: 20 })
      .events.filter((e) => e.title.startsWith('自动守卫恢复残留暂停任务'));
    assert.equal(healLogs.length, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AutoSyncScheduler task guard triggers zero_yield_hours early-stop only when no high+ finding and no valid credential breakthrough exist', async () => {
  const nowMs = Date.UTC(2026, 11, 14, 4, 0, 0);
  const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const unixAgo = (minutes: number) => Math.floor((nowMs - minutes * 60_000) / 1000);

  const taskStates: Record<string, string> = {
    '31': 'running', // 2.5h old, 0 high+ findings (only info + dismissed high), 0 cred_signal -> MUST early-stop
    '32': 'running', // 2.5h old, 1 active high finding -> MUST stay running
    '33': 'running', // 2.5h old, 0 findings, but has archived cred_signal >= 2 -> MUST stay running
    '34': 'running', // 1.2h old (< 2h threshold), 0 findings -> MUST stay running
    '35': 'running', // 2.5h old, only 1 medium finding (no high+ / no cred) -> MUST early-stop!
  };
  const openGoals: Record<string, number[]> = {
    '31': [3101],
    '32': [3201],
    '33': [3301],
    '34': [3401],
    '35': [3501],
  };

  const mockArtex = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-tok' }));
      return;
    }
    const m = /^\/api\/tasks\/(\d+)(.*)$/.exec(u.pathname);
    if (req.method === 'GET' && u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.entries(taskStates).map(([id, status]) => ({
            id: Number(id),
            name: `ZeroYieldTask-${id}`,
            status,
            paused: status === 'paused',
            in_flight: 1,
            last_activity_unix: unixAgo(3),
          })),
        ),
      );
      return;
    }
    if (m) {
      const tid = m[1];
      const sub = m[2];
      if (req.method === 'GET' && sub === '') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: Number(tid),
            name: `ZeroYieldTask-${tid}`,
            status: taskStates[tid],
            paused: taskStates[tid] === 'paused',
            in_flight: 1,
            goals_total: 1,
            goals_met: 0,
            last_activity_unix: unixAgo(3),
          }),
        );
        return;
      }
      if (req.method === 'GET' && sub === '/chat/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false }));
        return;
      }
      if (req.method === 'GET' && sub === '/intents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      if (req.method === 'GET' && sub === '/goals') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ goals: (openGoals[tid] || []).map((id) => ({ id, state: 'open' })) }));
        return;
      }
      if (req.method === 'POST' && sub === '/constraints') {
        await readJsonBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const delGoal = /^\/goals\/(\d+)$/.exec(sub);
      if (req.method === 'DELETE' && delGoal) {
        const gid = Number(delGoal[1]);
        openGoals[tid] = (openGoals[tid] || []).filter((g) => g !== gid);
        if (openGoals[tid].length === 0) taskStates[tid] = 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-guard-zero-yield-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [20],
    postPauseDelayMs: 10,
    resumeRetryDelaysMs: [20],
    postResumePollMs: [20],
    delayedCheckMs: [30],
  });
  const scheduler = new AutoSyncScheduler(db, orchestrator);

  try {
    db.saveFleetSettings({
      task_auto_complete_guard: {
        enabled: true,
        max_runtime_hours: 8,
        stall_minutes: 90,
        stall_min_runtime_hours: 2,
        skip_active_chat_minutes: 15,
        zero_yield_hours: 2,
      },
    });
    const node = db.createNode({
      name: 'zero-yield-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });

    // Seed archived high-signal credential hit for task 33 so it must be protected from zero-yield early-stop.
    db.upsertArchivedActivities([
      {
        node_id: node.id,
        task_id: '33',
        seq: 1,
        node_name: node.name,
        session_key: 'worker:w1',
        intent_id: '',
        worker: 'w1',
        main_seg: 0,
        ts: isoAgo(30),
        kind: 'text',
        tool: '',
        is_error: false,
        summary: 'Found valid OpenAI key sk-' + 'proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        detail: 'OPENAI_API_KEY=sk-' + 'proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: JSON.stringify({ text: 'OPENAI_API_KEY=sk-' + 'proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
        archived_at: isoAgo(30),
      },
    ]);
    assert.equal(db.hasTaskCredentialBreakthrough(node.id, '33'), true);
    assert.equal(db.hasTaskCredentialBreakthrough(node.id, '31'), false);

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date(nowMs).toISOString(),
      stats: {},
      tasks: [
        { id: 31, name: 'ZeroYieldTask-31', status: 'running', created_at: isoAgo(150), last_activity_unix: unixAgo(3), in_flight: 1 },
        { id: 32, name: 'ZeroYieldTask-32', status: 'running', created_at: isoAgo(150), last_activity_unix: unixAgo(3), in_flight: 1 },
        { id: 33, name: 'ZeroYieldTask-33', status: 'running', created_at: isoAgo(150), last_activity_unix: unixAgo(3), in_flight: 1 },
        { id: 34, name: 'ZeroYieldTask-34', status: 'running', created_at: isoAgo(70), last_activity_unix: unixAgo(3), in_flight: 1 },
        { id: 35, name: 'ZeroYieldTask-35', status: 'running', created_at: isoAgo(150), last_activity_unix: unixAgo(3), in_flight: 1 },
      ],
      findings: [
        { id: 1, task_id: 31, severity: 'info', state: 'confirmed' },
        { id: 2, task_id: 31, severity: 'high', state: 'dismissed' },
        { id: 3, task_id: 32, severity: 'high', state: 'confirmed' },
        { id: 4, task_id: 35, severity: 'medium', state: 'confirmed' },
      ],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const triggered = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(triggered, 2);
    assert.equal(taskStates['31'], 'done');
    assert.equal(taskStates['32'], 'running');
    assert.equal(taskStates['33'], 'running');
    assert.equal(taskStates['34'], 'running');
    assert.equal(taskStates['35'], 'done');
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AutoSyncScheduler empty-queue idle guard closes tasks masked by 10m planner heartbeats and supports native drain-close', async () => {
  const nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
  const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const unixAgo = (minutes: number) => Math.floor((nowMs - minutes * 60_000) / 1000);

  const taskStates: Record<string, string> = {
    '41': 'running', // 0 in_flight, last worker activity 35m ago, BUT planner heartbeat 2m ago bumped last_activity_unix!
    '42': 'running', // 1 in_flight worker, worker activity 35m ago -> NOT empty queue, must stay running
  };
  let drainCloseCalls = 0;

  const mockArtex = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-tok' }));
      return;
    }
    const m = /^\/api\/tasks\/(\d+)(.*)$/.exec(u.pathname);
    if (req.method === 'GET' && u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.entries(taskStates).map(([id, status]) => ({
            id: Number(id),
            name: `HeartbeatTask-${id}`,
            status,
            paused: false,
            in_flight: id === '42' ? 1 : 0,
            last_activity_unix: unixAgo(2), // planner heartbeat kept bumping this!
          })),
        ),
      );
      return;
    }
    if (m) {
      const tid = m[1];
      const sub = m[2];
      if (req.method === 'GET' && sub === '') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: Number(tid),
            name: `HeartbeatTask-${tid}`,
            status: taskStates[tid],
            paused: false,
            in_flight: tid === '42' ? 1 : 0,
            goals_total: 8,
            goals_met: 0,
            last_activity_unix: unixAgo(2),
          }),
        );
        return;
      }
      if (req.method === 'GET' && sub === '/chat/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false }));
        return;
      }
      if (req.method === 'GET' && sub === '/intents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: tid === '42' ? [{ id: 4201, state: 'running' }] : [] }));
        return;
      }
      if (req.method === 'GET' && sub === '/goals') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ goals: [{ id: Number(tid) * 100, state: 'open' }] }));
        return;
      }
      if (req.method === 'POST' && sub === '/force-complete') {
        await readJsonBody(req);
        taskStates[tid] = 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'done', cancelled_intents: 0, deleted_open_goals: 1, cancel_errors: [] }));
        return;
      }
      if (req.method === 'POST' && sub === '/drain-close') {
        drainCloseCalls++;
        const body = (await readJsonBody(req)) as { timeout_minutes?: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'running',
            draining: true,
            cancelled_intents: 2,
            deleted_open_goals: 8,
            active_intents_remaining: 1,
            timeout_minutes: body.timeout_minutes ?? 15,
            drain_deadline_unix: Math.floor((nowMs + 15 * 60_000) / 1000),
            cancel_errors: [],
            message: 'draining',
          }),
        );
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-guard-heartbeat-'));
  const config = createTestConfig(dir);
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);

  try {
    db.saveFleetSettings({
      task_auto_complete_guard: {
        enabled: true,
        max_runtime_hours: 8,
        stall_minutes: 90,
        stall_min_runtime_hours: 2,
        skip_active_chat_minutes: 15,
        zero_yield_hours: 0,
      },
    });
    const node = db.createNode({
      name: 'hb-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });

    // Task 41 had worker activity 35m ago, followed by an idle planner heartbeat 2m ago.
    db.upsertArchivedActivities([
      {
        node_id: node.id,
        task_id: '41',
        seq: 1,
        node_name: node.name,
        session_key: 'worker:w1',
        intent_id: '101',
        worker: 'work#1',
        main_seg: 0,
        ts: isoAgo(35),
        kind: 'result',
        tool: '',
        is_error: false,
        summary: 'final worker finished',
        detail: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: isoAgo(35),
      },
      {
        node_id: node.id,
        task_id: '41',
        seq: 2,
        node_name: node.name,
        session_key: 'planner',
        intent_id: '',
        worker: 'planner',
        main_seg: 0,
        ts: isoAgo(2),
        kind: 'result',
        tool: '',
        is_error: false,
        summary: '有效攻击面已穷尽，建议结单',
        detail: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: isoAgo(2),
      },
      {
        node_id: node.id,
        task_id: '42',
        seq: 1,
        node_name: node.name,
        session_key: 'worker:w1',
        intent_id: '4201',
        worker: 'work#1',
        main_seg: 0,
        ts: isoAgo(35),
        kind: 'tool_use',
        tool: 'Bash',
        is_error: false,
        summary: 'worker still running',
        detail: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: isoAgo(35),
      },
    ]);

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date(nowMs).toISOString(),
      stats: {},
      tasks: [
        { id: 41, name: 'HeartbeatTask-41', status: 'running', created_at: isoAgo(60), last_activity_unix: unixAgo(2), in_flight: 0 },
        { id: 42, name: 'HeartbeatTask-42', status: 'running', created_at: isoAgo(60), last_activity_unix: unixAgo(2), in_flight: 1 },
      ],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const triggered = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(triggered, 1);
    assert.equal(taskStates['41'], 'done');
    assert.equal(taskStates['42'], 'running');

    // Also verify orchestrator.drainCloseTask hits native ArtexStar /drain-close cleanly
    const drainRes = await orchestrator.drainCloseTask(node, '42', { timeoutMinutes: 15 });
    assert.equal(drainCloseCalls, 1);
    assert.equal(drainRes.mode, 'native_drain');
    assert.equal(drainRes.draining, true);
    assert.equal(drainRes.active_intents_remaining, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AutoSyncScheduler task guard skips chain_exhausted tasks in both snapshot and live checks so unscanned ammo is not closed as done', async () => {
  const nowMs = Date.UTC(2026, 11, 21, 18, 0, 0);
  const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const unixAgo = (minutes: number) => Math.floor((nowMs - minutes * 60_000) / 1000);

  const taskStates: Record<string, string> = {
    '51': 'running', // snapshot chain_exhausted -> skipped without force-complete
    '52': 'running', // snapshot ready, live chain_exhausted -> skipped without force-complete
    '53': 'running', // snapshot & live ready -> auto-completed
  };
  const liveFailoverByTask: Record<string, string> = {
    '51': 'chain_exhausted',
    '52': 'chain_exhausted',
    '53': 'ready',
  };

  const mockArtex = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-tok' }));
      return;
    }
    const m = /^\/api\/tasks\/(\d+)(.*)$/.exec(u.pathname);
    if (req.method === 'GET' && u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.entries(taskStates).map(([id, status]) => ({
            id: Number(id),
            name: `GuardFailoverTask-${id}`,
            status,
            paused: false,
            in_flight: 0,
            last_activity_unix: unixAgo(35),
            llm_failover_state: liveFailoverByTask[id],
          })),
        ),
      );
      return;
    }
    if (m) {
      const tid = m[1];
      const sub = m[2];
      if (req.method === 'GET' && sub === '') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: Number(tid),
            name: `GuardFailoverTask-${tid}`,
            status: taskStates[tid],
            paused: false,
            in_flight: 0,
            goals_total: 8,
            goals_met: 0,
            last_activity_unix: unixAgo(35),
            llm_failover_state: liveFailoverByTask[tid],
          }),
        );
        return;
      }
      if (req.method === 'GET' && sub === '/chat/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false }));
        return;
      }
      if (req.method === 'GET' && sub === '/intents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      if (req.method === 'GET' && sub === '/goals') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ goals: [{ id: Number(tid) * 100, state: 'open' }] }));
        return;
      }
      if (req.method === 'POST' && sub === '/force-complete') {
        await readJsonBody(req);
        taskStates[tid] = 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'done', cancelled_intents: 0, deleted_open_goals: 1, cancel_errors: [] }));
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-guard-exhausted-'));
  const config = createTestConfig(dir);
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);

  try {
    db.saveFleetSettings({
      task_auto_complete_guard: {
        enabled: true,
        max_runtime_hours: 8,
        stall_minutes: 60,
        stall_min_runtime_hours: 2,
        skip_active_chat_minutes: 15,
        zero_yield_hours: 0,
      },
    });
    const node = db.createNode({
      name: 'exh-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });

    for (const tid of ['51', '52', '53']) {
      db.upsertArchivedActivities([
        {
          node_id: node.id,
          task_id: tid,
          seq: 1,
          node_name: node.name,
          session_key: 'worker:w1',
          intent_id: `${tid}01`,
          worker: 'work#1',
          main_seg: 0,
          ts: isoAgo(35),
          kind: 'result',
          tool: '',
          is_error: false,
          summary: 'last worker event',
          detail: '',
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          raw_json: '{}',
          archived_at: isoAgo(35),
        },
      ]);
    }

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date(nowMs).toISOString(),
      stats: {},
      tasks: [
        { id: 51, name: 'GuardFailoverTask-51', status: 'running', created_at: isoAgo(60), last_activity_unix: unixAgo(35), in_flight: 0, llm_failover_state: 'chain_exhausted' },
        { id: 52, name: 'GuardFailoverTask-52', status: 'running', created_at: isoAgo(60), last_activity_unix: unixAgo(35), in_flight: 0, llm_failover_state: 'ready' },
        { id: 53, name: 'GuardFailoverTask-53', status: 'running', created_at: isoAgo(60), last_activity_unix: unixAgo(35), in_flight: 0, llm_failover_state: 'ready' },
      ],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const triggered = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(triggered, 1);
    assert.equal(taskStates['51'], 'running');
    assert.equal(taskStates['52'], 'running');
    assert.equal(taskStates['53'], 'done');

    const logs = db.listLogs({ limit: 50 }).events;
    assert.ok(logs.some((l) => l.title.includes('自动守卫跳过断粮任务') && l.title.includes('#51')));
    assert.ok(logs.some((l) => l.title.includes('自动守卫跳过断粮任务') && l.title.includes('#52')));
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

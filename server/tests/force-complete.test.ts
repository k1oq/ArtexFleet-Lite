import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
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

test('force-complete prefers zero-LLM API open-goal deletion on 0.4.8, triggers running->done hook, and falls back on legacy nodes', async () => {
  const constraintCalls: Array<{ taskId: string; kind: unknown; text: unknown }> = [];
  const intentControlCalls: Array<{ taskId: string; intentId: string; action: unknown; mode: unknown; reason: unknown }> = [];
  const deletedGoals: Array<{ taskId: string; goalId: string }> = [];
  const taskControlCalls: Array<{ taskId: string; action: unknown }> = [];
  const chatMessages: Array<{ taskId: string; message: string }> = [];

  const taskStates: Record<string, string> = { '8': 'running', '9': 'paused', '10': 'running', '11': 'running' };
  const hungPlannerTasks = new Set(['11']);
  const intents11: Array<{ id: number; state: string }> = [{ id: 5101, state: 'exhausted' }];
  const eventTimeline11: string[] = [];
  const goalsByTask: Record<string, Array<{ id: number; state: string; text: string }>> = {
    '8': [
      { id: 1443, state: 'met', text: 'gateway goal already met' },
      { id: 1442, state: 'open', text: '11 providers real keys' },
    ],
    '9': [{ id: 3002, state: 'open', text: 'paused open goal' }],
    '11': [
      { id: 5001, state: 'met', text: 'gateway goal already met' },
      { id: 5002, state: 'open', text: 'hung planner open goal' },
    ],
  };

  const maybeCompleteTask = (tid: string) => {
    const goals = goalsByTask[tid];
    const hasActive11 =
      tid === '11' &&
      intents11.some((it) => ['running', 'open', 'paused', 'active', 'claimed'].includes(it.state));
    if (
      goals &&
      !goals.some((g) => g.state === 'open') &&
      taskStates[tid] !== 'paused' &&
      !hungPlannerTasks.has(tid) &&
      !hasActive11
    ) {
      taskStates[tid] = 'done';
    }
  };

  const mockArtex = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-mock-048' }));
      return;
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { id: 8, name: 'S5-open-goal', status: taskStates['8'] },
          { id: 9, name: 'S6-paused-goal', status: taskStates['9'] },
          { id: 10, name: 'S7-legacy-fallback', status: taskStates['10'] },
          { id: 11, name: 'S11-hung-planner', status: taskStates['11'] },
        ]),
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
          status: taskStates[tid] || 'running',
          paused: taskStates[tid] === 'paused',
        }),
      );
      return;
    }

    const mGoalsGet = pathname.match(/^\/api\/tasks\/(\d+)\/goals$/);
    if (mGoalsGet && req.method === 'GET') {
      const tid = mGoalsGet[1];
      if (!goalsByTask[tid]) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'goals endpoint unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goals: goalsByTask[tid] }));
      return;
    }

    const mGoalDel = pathname.match(/^\/api\/tasks\/(\d+)\/goals\/(\d+)$/);
    if (mGoalDel && req.method === 'DELETE') {
      const tid = mGoalDel[1];
      const gid = Number(mGoalDel[2]);
      deletedGoals.push({ taskId: tid, goalId: String(gid) });
      goalsByTask[tid] = (goalsByTask[tid] || []).filter((g) => g.id !== gid);
      maybeCompleteTask(tid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const mConstraint = pathname.match(/^\/api\/tasks\/(\d+)\/constraints$/);
    if (mConstraint && req.method === 'POST') {
      const body = await readJsonBody(req);
      constraintCalls.push({ taskId: mConstraint[1], kind: body.kind, text: body.text });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 62 }));
      return;
    }

    const mTaskCtrl = pathname.match(/^\/api\/tasks\/(\d+)\/control$/);
    if (mTaskCtrl && req.method === 'POST') {
      const tid = mTaskCtrl[1];
      const body = await readJsonBody(req);
      taskControlCalls.push({ taskId: tid, action: body.action });
      if (body.action === 'pause') {
        taskStates[tid] = 'paused';
        if (tid === '11') {
          eventTimeline11.push('pause');
          if (!intents11.some((it) => it.id === 5199)) {
            intents11.push({ id: 5199, state: 'open' });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paused' }));
        return;
      }
      if (body.action === 'resume') {
        hungPlannerTasks.delete(tid);
        if (tid === '11') eventTimeline11.push('resume');
        taskStates[tid] = 'running';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'running' }));
        maybeCompleteTask(tid);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: taskStates[tid] || 'running' }));
      return;
    }

    const mIntentCtrl = pathname.match(/^\/api\/tasks\/(\d+)\/intents\/(\d+)\/control$/);
    if (mIntentCtrl && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (mIntentCtrl[1] === '11' && body.action === 'cancel') {
        eventTimeline11.push(`cancel:${mIntentCtrl[2]}`);
        const target = intents11.find((it) => String(it.id) === mIntentCtrl[2]);
        if (target) target.state = 'deleted';
      }
      intentControlCalls.push({
        taskId: mIntentCtrl[1],
        intentId: mIntentCtrl[2],
        action: body.action,
        mode: body.mode,
        reason: body.reason,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/api/exploration/intents' && req.method === 'GET') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const items =
        tid === '8'
          ? [
              { id: 2108, state: 'running' },
              { id: 2110, state: 'open' },
              { id: 2112, state: 'paused' },
              { id: 2050, state: 'done' },
              { id: 2040, state: 'stopped' },
            ]
          : tid === '9'
            ? [{ id: 3001, state: 'paused' }]
            : tid === '11'
              ? intents11
              : [{ id: 4001, state: 'open' }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items, has_more: false }));
      return;
    }

    if (pathname === '/api/exploration/nodes' && req.method === 'GET') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const items = tid === '10' ? [{ id: 4010, kind: 'fact', state: 'confirmed' }] : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items }));
      return;
    }

    const mChatStatus = pathname.match(/^\/api\/tasks\/(\d+)\/chat\/status$/);
    if (mChatStatus && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: false }));
      return;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const body = await readJsonBody(req);
      chatMessages.push({ taskId: tid, message: String(body.message || '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'ok', mode: 'sync' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-force-complete-'));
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
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const node = db.createNode({
      name: 'node-135',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'pw',
    });

    db.upsertSessionIndex({
      node_id: node.id,
      task_id: '8',
      node_name: node.name,
      task_name: 'S8-test',
      task_status: 'running',
      goal_preview: '',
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
      last_activity_ts: new Date().toISOString(),
      last_activity_summary: 'running',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      archived_count: 0,
      milestones: [],
      collected_at: new Date(Date.now() - 60_000).toISOString(),
      error: '',
      task_created_at: new Date(Date.now() - 120_000).toISOString(),
      task_started_at: new Date(Date.now() - 120_000).toISOString(),
      task_finished_at: '',
      runtime_seconds: 120,
      needs_human_decision: true,
    });

    // 1. Running task #8 -> pure API instant completion (deletes ONLY open #1442, preserves met #1443, no wrapup chat!)
    const res8 = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/8/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res8.status, 200);
    const json8 = (await res8.json()) as {
      ok: boolean;
      mode: string;
      completed: boolean;
      constraint_added: boolean;
      total_active_intents: number;
      cancelled_intents: number;
      open_goals_found: number;
      deleted_open_goals: number;
      resumed_from_paused: boolean;
      chat_dispatched: boolean;
    };
    assert.equal(json8.ok, true);
    assert.equal(json8.mode, 'api_instant');
    assert.equal(json8.completed, true);
    assert.equal(json8.constraint_added, true);
    assert.equal(json8.total_active_intents, 3);
    assert.equal(json8.cancelled_intents, 3);
    assert.equal(json8.open_goals_found, 1);
    assert.equal(json8.deleted_open_goals, 1);
    assert.equal(json8.resumed_from_paused, false);
    assert.equal(json8.chat_dispatched, false);

    const updatedIdx8 = db.listSessionIndex({ nodeId: node.id, taskId: '8' })[0];
    assert.ok(updatedIdx8);
    assert.equal(updatedIdx8.task_status, 'done');
    assert.equal(updatedIdx8.needs_human_decision, false);
    assert.ok(updatedIdx8.task_finished_at && updatedIdx8.task_finished_at.length > 0);

    assert.deepEqual(
      deletedGoals.filter((d) => d.taskId === '8'),
      [{ taskId: '8', goalId: '1442' }],
    );
    assert.equal(goalsByTask['8'].length, 1);
    assert.equal(goalsByTask['8'][0].id, 1443);

    const cancelledIds = intentControlCalls
      .filter((c) => c.taskId === '8')
      .map((c) => c.intentId)
      .sort();
    assert.deepEqual(cancelledIds, ['2108', '2110', '2112']);
    for (const c of intentControlCalls) {
      assert.equal(c.action, 'cancel');
      assert.equal(c.mode, 'soft');
    }

    // Immediate status poll inside forceCompleteTask should already have fired hook-running-to-done!
    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '8' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs8 = db.listStatusHookLogs(10).filter((l) => l.task_id === '8');
    assert.equal(logs8.length, 1);
    assert.equal(logs8[0].rule_id, 'hook-running-to-done');
    assert.equal(logs8[0].from_status, 'running');
    assert.equal(logs8[0].to_status, 'done');
    assert.equal(logs8[0].status, 'sent');
    // Only the harvest hook message was sent via chat for task 8 (no wrapup prompt needed)
    const msgs8 = chatMessages.filter((m) => m.taskId === '8');
    assert.equal(msgs8.length, 1);
    assert.ok(msgs8[0].message.includes('node_detail'));
    assert.ok(!msgs8[0].message.includes('list_credentials'));

    // 2. Paused task #9 -> deletes open goal #3002, soft-cancels #3001, resumes Planner -> immediate completion + hook!
    db.setTaskStatusBaseline(node.id, '9', 'paused', 'paused');
    const res9 = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/9/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res9.status, 200);
    const json9 = (await res9.json()) as {
      mode: string;
      completed: boolean;
      resumed_from_paused: boolean;
      deleted_open_goals: number;
      cancelled_intents: number;
      chat_dispatched: boolean;
    };
    assert.equal(json9.mode, 'api_instant');
    assert.equal(json9.completed, true);
    assert.equal(json9.resumed_from_paused, true);
    assert.equal(json9.deleted_open_goals, 1);
    assert.equal(json9.cancelled_intents, 1);
    assert.equal(json9.chat_dispatched, false);
    assert.equal(taskControlCalls.some((c) => c.taskId === '9' && c.action === 'resume'), true);

    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '9' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs9 = db.listStatusHookLogs(10).filter((l) => l.task_id === '9');
    assert.equal(logs9.length, 1);
    assert.equal(logs9[0].rule_id, 'hook-running-to-done');
    assert.equal(logs9[0].status, 'sent');

    // 3. Legacy node task #10 (goals API 404) -> falls back cleanly to chat_fallback
    const res10 = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/10/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res10.status, 200);
    const json10 = (await res10.json()) as {
      mode: string;
      completed: boolean;
      fact_id_hint: string | null;
      chat_dispatched: boolean;
      cancelled_intents: number;
    };
    assert.equal(json10.mode, 'chat_fallback');
    assert.equal(json10.completed, false);
    assert.equal(json10.fact_id_hint, '4010');
    assert.equal(json10.chat_dispatched, true);
    assert.equal(json10.cancelled_intents, 1);
    const msgs10 = chatMessages.filter((m) => m.taskId === '10');
    assert.equal(msgs10.length, 1);
    assert.ok(msgs10[0].message.includes('#4010'));
    assert.ok(!msgs10[0].message.includes('record_fact'));

    orchestrator.evaluateTaskStatusTransitions(node, [{ id: '10', name: 'S7-legacy-fallback', status: 'done' }]);
    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '10' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs10 = db.listStatusHookLogs(10).filter((l) => l.task_id === '10');
    assert.equal(logs10.length, 1);
    assert.equal(logs10[0].rule_id, 'hook-running-to-done');
    assert.equal(logs10[0].status, 'sent');

    // 4. Hung planner task #11 with race-spawned intent #5199 -> waits 8s, pauses, cancels #5199, resumes and completes!
    const res11 = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/11/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res11.status, 200);
    const json11 = (await res11.json()) as {
      ok: boolean;
      mode: string;
      completed: boolean;
      deleted_open_goals: number;
      total_active_intents: number;
      cancelled_intents: number;
      post_pause_cancelled_intents: number;
      planner_wakeup_attempted: boolean;
      resumed_from_paused: boolean;
    };
    assert.equal(json11.ok, true);
    assert.equal(json11.mode, 'api_instant');
    assert.equal(json11.completed, true);
    assert.equal(json11.deleted_open_goals, 1);
    assert.equal(json11.total_active_intents, 1);
    assert.equal(json11.cancelled_intents, 1);
    assert.equal(json11.post_pause_cancelled_intents, 1);
    assert.equal(json11.planner_wakeup_attempted, true);
    assert.equal(json11.resumed_from_paused, false);
    assert.deepEqual(eventTimeline11, ['pause', 'cancel:5199', 'resume']);
    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '11' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs11 = db.listStatusHookLogs(10).filter((l) => l.task_id === '11');
    assert.equal(logs11.length, 1);
    assert.equal(logs11[0].rule_id, 'hook-running-to-done');
    assert.equal(logs11[0].from_status, 'running');
    assert.equal(logs11[0].to_status, 'done');
    assert.equal(logs11[0].status, 'sent');
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('force-complete recovers from fetch failed during pause->resume wakeup without stranding paused or firing pause hook', async () => {
  // Task 21: pause succeeds, first 2 resume attempts drop socket (fetch failed), 3rd resume succeeds.
  // Task 22: pause drops socket AFTER pausing server-side -> recovery probes paused state and resumes to done.
  // Task 23: pause succeeds, first 4 resume attempts drop socket (exceeds immediate retries -> left_paused=true),
  //          then delayed timer fires fallback resume and finishes to done without ever firing running->paused hook.
  const taskStates: Record<string, string> = { '21': 'running', '22': 'running', '23': 'running' };
  const hungPlannerTasks = new Set(['21', '22', '23']);
  const goalsByTask: Record<string, Array<{ id: number; state: string; text: string }>> = {
    '21': [{ id: 2101, state: 'open', text: 'open 21' }],
    '22': [{ id: 2201, state: 'open', text: 'open 22' }],
    '23': [{ id: 2301, state: 'open', text: 'open 23' }],
  };
  const resumeAttempts: Record<string, number> = { '21': 0, '22': 0, '23': 0 };
  let paused21ObservedMidWakeup = false;
  let orchestratorRef: FleetOrchestrator | null = null;
  let nodeRef: ReturnType<FleetDB['createNode']> | null = null;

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
      res.end(JSON.stringify({ token: 'jwt-wakeup-recovery' }));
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
        }),
      );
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
      res.end(JSON.stringify({ id: 700 }));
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
        if (tid === '21' && orchestratorRef && nodeRef && !paused21ObservedMidWakeup) {
          paused21ObservedMidWakeup = true;
          // Simulate a concurrent snapshot observing paused right inside the wakeup window!
          orchestratorRef.evaluateTaskStatusTransitions(nodeRef, [
            { id: 21, name: 'Task-21', status: 'paused', paused: true },
          ]);
        }
        if (tid === '22') {
          // Simulate socket reset AFTER server already paused the task!
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paused' }));
        return;
      }
      if (body.action === 'resume') {
        resumeAttempts[tid] = (resumeAttempts[tid] || 0) + 1;
        if (tid === '21' && resumeAttempts[tid] <= 2) {
          req.socket.destroy();
          return;
        }
        if (tid === '23' && resumeAttempts[tid] <= 3) {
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-force-complete-recovery-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [20],
    postPauseDelayMs: 20,
    resumeRetryDelaysMs: [30, 40],
    postResumePollMs: [20, 30],
    delayedCheckMs: [80, 180],
  });
  orchestratorRef = orchestrator;

  try {
    const node = db.createNode({
      name: 'node-wakeup-recovery',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'pw',
    });
    nodeRef = node;
    for (const id of ['21', '22', '23']) {
      db.setTaskStatusBaseline(node.id, id, 'running', '');
    }

    // Subcase A (Task 21): 2 resume socket drops -> 3rd succeeds -> done, zero paused hooks!
    const res21 = await orchestrator.forceCompleteTask(node, '21');
    assert.equal(res21.completed, true);
    assert.equal(res21.left_paused, false);
    assert.equal(taskStates['21'], 'done');
    assert.equal(resumeAttempts['21'], 3);
    assert.equal(paused21ObservedMidWakeup, true);

    // Subcase B (Task 22): pause itself drops socket after pausing -> probes paused -> resumes to done!
    const res22 = await orchestrator.forceCompleteTask(node, '22');
    assert.equal(res22.completed, true);
    assert.equal(res22.left_paused, false);
    assert.equal(taskStates['22'], 'done');
    assert.equal(resumeAttempts['22'], 1);

    // Subcase C (Task 23): all 3 immediate resume attempts fail -> left_paused=true -> delayed timer resumes to done!
    const res23 = await orchestrator.forceCompleteTask(node, '23');
    assert.equal(res23.completed, false);
    assert.equal(res23.left_paused, true);
    assert.equal(taskStates['23'], 'paused');
    // Concurrent sync seeing paused during delayed recovery must NOT fire hook-running-to-paused!
    orchestrator.evaluateTaskStatusTransitions(node, [{ id: 23, name: 'Task-23', status: 'paused', paused: true }]);

    for (let i = 0; i < 40; i++) {
      if (String(taskStates['23']) === 'done') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(String(taskStates['23']), 'done');

    for (let i = 0; i < 40; i++) {
      const doneHooks = new Set(
        db
          .listStatusHookLogs(30)
          .filter((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent')
          .map((l) => l.task_id),
      );
      if (doneHooks.has('21') && doneHooks.has('22') && doneHooks.has('23')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const allLogs = db.listStatusHookLogs(30);
    const pausedHooks = allLogs.filter((l) => l.rule_id === 'hook-running-to-paused');
    assert.equal(pausedHooks.length, 0, `unexpected running->paused hooks: ${JSON.stringify(pausedHooks)}`);
    const doneHookIds = allLogs
      .filter((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent')
      .map((l) => l.task_id)
      .sort();
    assert.deepEqual(doneHookIds, ['21', '22', '23']);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /force-complete with async_wakeup=true returns immediately while completing hung planner in background', async () => {
  let taskState: 'running' | 'paused' | 'done' = 'running';
  let openGoals = [901];
  const timeline: string[] = [];

  const mockArtex = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-tok' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 99, name: 'AsyncWakeupTask', status: taskState, paused: taskState === 'paused' }]));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tasks/99') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 99, name: 'AsyncWakeupTask', status: taskState, paused: taskState === 'paused' }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/tasks/99/constraints') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tasks/99/intents') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tasks/99/goals') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goals: openGoals.map((id) => ({ id, state: 'open' })) }));
      return;
    }
    if (req.method === 'DELETE' && u.pathname === '/api/tasks/99/goals/901') {
      openGoals = [];
      // Intentionally stays running until pause -> resume wakeup completes
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/tasks/99/control') {
      const body = await readJsonBody(req);
      const action = String(body.action || '');
      timeline.push(action);
      if (action === 'pause') {
        await new Promise((r) => setTimeout(r, 120));
        taskState = 'paused';
      } else if (action === 'resume') {
        await new Promise((r) => setTimeout(r, 80));
        taskState = 'done';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: taskState }));
      return;
    }
    if (req.method === 'POST' && (u.pathname === '/api/chat' || u.pathname === '/api/tasks/99/chat')) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reply: 'harvest ok', mode: 'sync' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fc-async-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [20, 20],
    postPauseDelayMs: 30,
    resumeRetryDelaysMs: [20],
    postResumePollMs: [20],
    delayedCheckMs: [40],
  });
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const node = db.createNode({
      name: 'async-fc-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(node.id, '99', 'running', '');

    const t0 = Date.now();
    const resp = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/99/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ async_wakeup: true }),
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as {
      ok: boolean;
      completed: boolean;
      planner_wakeup_attempted: boolean;
      background_wakeup_queued?: boolean;
    };
    assert.equal(json.ok, true);
    assert.equal(json.completed, false);
    assert.equal(json.planner_wakeup_attempted, true);
    assert.equal(json.background_wakeup_queued, true);
    // Returned before the slow 230ms+ pause->resume cycle completed
    assert.ok(elapsedMs < 200, `expected fast return, got ${elapsedMs}ms`);

    // Wait for background wakeup to finish and settle to done
    for (let i = 0; i < 40; i++) {
      if (String(taskState) === 'done' && db.listStatusHookLogs(20).some((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(String(taskState), 'done');
    assert.deepEqual(timeline, ['pause', 'resume']);
    assert.equal(
      db.listStatusHookLogs(20).filter((l) => l.rule_id === 'hook-running-to-paused').length,
      0,
    );
    assert.equal(
      db.listStatusHookLogs(20).filter((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent').length,
      1,
    );
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('background async_wakeup failure queues scheduler self-heal even with task guard disabled, pauses->done keeps harvest hook, and tunnel nodes refresh on transport error', async () => {
  const nowMs = Date.UTC(2026, 11, 14, 7, 0, 0);
  const taskStates: Record<string, string> = {
    '101': 'running', // async_wakeup=true -> resume fails initially -> self-heals on scheduler tick even when guard disabled!
    '102': 'paused',  // already paused task with 'paused' baseline -> resumed to done triggers harvest hook!
    '103': 'running', // tunnel-mode node -> 1st resume drops socket -> closeTunnel() called once -> 2nd resume succeeds!
  };
  let blockResume101 = true;
  let resumeAttempts103 = 0;

  const mockArtex = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-tok-recovery' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          Object.keys(taskStates).map((id) => ({
            id: Number(id),
            name: `Task-${id}`,
            status: taskStates[id],
            paused: taskStates[id] === 'paused',
          })),
        ),
      );
      return;
    }
    const mTask = u.pathname.match(/^\/api\/tasks\/(\d+)$/);
    if (mTask && req.method === 'GET') {
      const id = mTask[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: Number(id), name: `Task-${id}`, status: taskStates[id], paused: taskStates[id] === 'paused' }));
      return;
    }
    const mConstraints = u.pathname.match(/^\/api\/tasks\/(\d+)\/constraints$/);
    if (mConstraints && req.method === 'POST') {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const mIntents = u.pathname.match(/^\/api\/tasks\/(\d+)\/intents$/);
    if (mIntents && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    const mGoals = u.pathname.match(/^\/api\/tasks\/(\d+)\/goals$/);
    if (mGoals && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goals: [] }));
      return;
    }
    const mCtrl = u.pathname.match(/^\/api\/tasks\/(\d+)\/control$/);
    if (mCtrl && req.method === 'POST') {
      const id = mCtrl[1];
      const body = await readJsonBody(req);
      const action = String(body.action || '');
      if (action === 'pause') {
        taskStates[id] = 'paused';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paused' }));
        return;
      }
      if (action === 'resume') {
        if (id === '101' && blockResume101) {
          req.socket.destroy();
          return;
        }
        if (id === '103') {
          resumeAttempts103++;
          if (resumeAttempts103 === 1) {
            req.socket.destroy();
            return;
          }
        }
        taskStates[id] = 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'done' }));
        return;
      }
    }
    if (req.method === 'POST' && (u.pathname === '/api/chat' || /^\/api\/tasks\/\d+\/chat$/.test(u.pathname))) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reply: 'harvest ok', mode: 'sync' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${u.pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fc-selfheal-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [15],
    postPauseDelayMs: 15,
    resumeRetryDelaysMs: [15],
    postResumePollMs: [15],
    delayedCheckMs: [],
  });
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    // Enable hook-running-to-paused explicitly in test DB to verify suppression holds even after wakeup guard expires!
    const existingPausedRule = db.listStatusHookRules().find((r) => r.id === 'hook-running-to-paused');
    assert.ok(existingPausedRule);
    db.upsertStatusHookRule({ ...existingPausedRule, enabled: true });

    // Disable automatic task guard to prove pending-resume self-heal still recovers manual background wakeups!
    db.saveFleetSettings({
      task_auto_complete_guard: {
        enabled: false,
        max_runtime_hours: 6,
        stall_minutes: 90,
        stall_min_runtime_hours: 2,
        skip_active_chat_minutes: 15,
        zero_yield_hours: 2,
      },
    });

    const nodeDirect = db.createNode({
      name: 'direct-selfheal-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(nodeDirect.id, '101', 'running', '');
    db.setTaskStatusBaseline(nodeDirect.id, '102', 'paused', '');

    // 1. Trigger background async_wakeup on #101 while resume fails all retries (delayedCheckMs=[] -> stranded in paused)
    const resp101 = await fetch(
      `${baseUrl}/api/nodes/${encodeURIComponent(nodeDirect.id)}/tasks/101/force-complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ async_wakeup: true }),
      },
    );
    assert.equal(resp101.status, 200);
    for (let i = 0; i < 60; i++) {
      if (orchestrator.getForceCompletePendingResume(nodeDirect.id, '101')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(orchestrator.getForceCompletePendingResume(nodeDirect.id, '101'), 'expected #101 queued in pendingForceCompleteResumes');
    assert.equal(taskStates['101'], 'paused');

    // Simulate wakeup TTL expiring while still queued for self-heal: paused sync MUST still NOT fire hook-running-to-paused!
    orchestrator.clearForceCompleteWakeupGuard(nodeDirect.id, '101');
    orchestrator.evaluateTaskStatusTransitions(nodeDirect, [{ id: 101, name: 'Task-101', status: 'paused', paused: true }]);
    assert.equal(db.listStatusHookLogs(20).filter((l) => l.rule_id === 'hook-running-to-paused').length, 0);

    // Seed snapshot showing #101 paused, restore network, and tick scheduler with guard disabled!
    db.upsertSnapshot({
      node_id: nodeDirect.id,
      synced_at: new Date(nowMs).toISOString(),
      stats: {},
      tasks: [{ id: 101, name: 'Task-101', status: 'paused', paused: true }],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    blockResume101 = false;
    const healed = await scheduler.checkTaskAutoCompleteGuard(undefined, { force: true, nowMs });
    assert.equal(healed, 1);
    assert.equal(taskStates['101'], 'done');
    assert.equal(orchestrator.getForceCompletePendingResume(nodeDirect.id, '101'), undefined);

    // 2. Task #102 started already paused with 'paused' baseline -> force-complete must restore baseline & fire hook-running-to-done!
    const res102 = await orchestrator.forceCompleteTask(nodeDirect, '102');
    assert.equal(res102.completed, true);
    assert.equal(taskStates['102'], 'done');

    for (let i = 0; i < 40; i++) {
      const sentIds = db
        .listStatusHookLogs(30)
        .filter((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent')
        .map((l) => l.task_id);
      if (sentIds.includes('101') && sentIds.includes('102')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const hookLogs = db.listStatusHookLogs(30);
    assert.equal(hookLogs.filter((l) => l.rule_id === 'hook-running-to-paused').length, 0);
    const doneIds = hookLogs
      .filter((l) => l.rule_id === 'hook-running-to-done' && l.status === 'sent')
      .map((l) => l.task_id);
    assert.ok(doneIds.includes('101'));
    assert.ok(doneIds.includes('102'));

    // 3. Tunnel-mode node #103 -> 1st resume transport failure closes stale tunnel once before retry succeeds
    const nodeTunnel = db.createNode({
      name: 'tunnel-refresh-node',
      host: '127.0.0.1',
      access_mode: 'tunnel',
      artex_port: aAddr.port,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(nodeTunnel.id, '103', 'running', '');
    let closeTunnelCount = 0;
    const origEnsureTunnel = tunnels.ensureTunnel.bind(tunnels);
    tunnels.ensureTunnel = async (id: string) => {
      if (id === nodeTunnel.id) {
        return {
          nodeId: id,
          nodeName: nodeTunnel.name,
          localPort: aAddr.port,
          remoteHost: '127.0.0.1',
          remotePort: aAddr.port,
          url: `http://127.0.0.1:${aAddr.port}`,
          createdAt: new Date().toISOString(),
        };
      }
      return origEnsureTunnel(id);
    };
    const origCloseTunnel = tunnels.closeTunnel.bind(tunnels);
    tunnels.closeTunnel = (id: string) => {
      if (id === nodeTunnel.id) closeTunnelCount++;
      return origCloseTunnel(id);
    };

    const res103 = await orchestrator.forceCompleteTask(nodeTunnel, '103');
    assert.equal(res103.completed, true);
    assert.equal(taskStates['103'], 'done');
    assert.equal(resumeAttempts103, 2);
    assert.equal(closeTunnelCount, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('force-complete prefers ArtexStar native POST /api/tasks/:id/force-complete fast path and triggers running->done hook', async () => {
  let nativeCalls = 0;
  let unexpectedOtherCalls = 0;
  let taskStatus = 'running';
  const chatMessages: Array<{ taskId: string; message: string }> = [];

  const mockArtex = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-mock-artexstar' }));
      return;
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 77, name: 'S77-ArtexStar', status: taskStatus }]));
      return;
    }

    if (pathname === '/api/tasks/77/chat/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: false }));
      return;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const tid = parsedUrl.searchParams.get('task') || '';
      const body = await readJsonBody(req);
      chatMessages.push({ taskId: tid, message: String(body.message || '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: 'ok', mode: 'sync' }));
      return;
    }

    if (pathname === '/api/tasks/77/force-complete' && req.method === 'POST') {
      nativeCalls++;
      taskStatus = 'done';
      const body = await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          status: 'done',
          cancelled_intents: 3,
          deleted_open_goals: 2,
          cancel_errors: [],
          reason_echo: body.reason,
        }),
      );
      return;
    }

    if (
      pathname.includes('/constraints') ||
      pathname.includes('/goals') ||
      pathname.includes('/intents/') ||
      pathname.includes('/control')
    ) {
      unexpectedOtherCalls++;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `should not be called on ArtexStar native fast path: ${pathname}` }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fc-star-'));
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
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const node = db.createNode({
      name: 'artexstar-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(node.id, '77', 'running', '');

    const resp = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/77/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'artexstar fast close' }),
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'api_instant');
    assert.equal(body.native_fast_path, true);
    assert.equal(body.completed, true);
    assert.equal(body.cancelled_intents, 3);
    assert.equal(body.deleted_open_goals, 2);
    assert.equal(nativeCalls, 1);
    assert.equal(unexpectedOtherCalls, 0);

    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '77' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs77 = db.listStatusHookLogs(10).filter((l) => l.task_id === '77');
    assert.equal(logs77.length, 1);
    assert.equal(logs77[0].rule_id, 'hook-running-to-done');
    assert.equal(logs77[0].from_status, 'running');
    assert.equal(logs77[0].to_status, 'done');
    assert.equal(logs77[0].status, 'sent');
    assert.equal(chatMessages.filter((m) => m.taskId === '77').length, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('force-complete retries hard cancel and falls back to orphan intent reconciler when soft+hard cancel both fail', async () => {
  const intentCalls: Array<{ intentId: string; mode: unknown }> = [];
  const reconciledCalls: Array<{ taskId: string; intentIds: string[] }> = [];
  const chatMessages: string[] = [];

  const runningIntents = new Set(['6001', '6002']);
  let taskStatus = 'running';
  let paused = false;

  const mockArtex = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'tok-orphan' }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 12, name: 'OrphanTask', status: taskStatus, paused }]));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/tasks/12') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 12, name: 'OrphanTask', status: taskStatus, paused }));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/tasks/12/force-complete') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported on 0.4.8' }));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/tasks/12/constraints') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/tasks/12/goals') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 7212, state: 'met', text: 'already met' }]));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/exploration/intents') {
      const tid = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('task') || '';
      if (tid !== '12') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unexpected task id' }));
        return;
      }
      const items = [
        { id: 6001, state: runningIntents.has('6001') ? 'running' : 'stopped' },
        { id: 6002, state: runningIntents.has('6002') ? 'running' : 'stopped' },
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items, has_more: false }));
      return;
    }
    const intentMatch = pathname.match(/^\/api\/tasks\/12\/intents\/(\d+)\/control$/);
    if (req.method === 'POST' && intentMatch) {
      const intentId = intentMatch[1];
      const body = await readJsonBody(req);
      intentCalls.push({ intentId, mode: body.mode });
      if (intentId === '6001' && body.mode === 'hard') {
        runningIntents.delete('6001');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'intent not active in memory' }));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/tasks/12/control') {
      const body = await readJsonBody(req);
      if (body.action === 'pause') {
        paused = true;
        taskStatus = 'paused';
      } else if (body.action === 'resume') {
        paused = false;
        taskStatus = runningIntents.size === 0 ? 'done' : 'running';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '12', paused, status: taskStatus }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/tasks/12/chat/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ running: false }));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/chat') {
      const body = await readJsonBody(req);
      chatMessages.push(String(body.message || ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reply: 'harvested', mode: 'sync' }));
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/tasks/12/findings' || pathname === '/api/tasks/12/credentials')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/tasks/12/activity') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [], has_more: false }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  await new Promise<void>((r) => mockArtex.listen(0, '127.0.0.1', r));
  const aAddr = mockArtex.address();
  assert.ok(aAddr && typeof aAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fc-orphan-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setForceCompleteTimingForTest({
    initialPollMs: [5, 5],
    postPauseDelayMs: 5,
    resumeRetryDelaysMs: [10],
    postResumePollMs: [5, 5],
    delayedCheckMs: [],
  });
  orchestrator.setHarvestHookTimingForTest({ pollIntervalMs: 5, maxPolls: 2, guardTtlMs: 5_000 });
  orchestrator.setOrphanIntentReconcilerForTest(async (_node, taskId, intentIds) => {
    reconciledCalls.push({ taskId, intentIds: [...intentIds] });
    for (const id of intentIds) runningIntents.delete(id);
    return intentIds.length;
  });

  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const srvAddr = srv.address();
  assert.ok(srvAddr && typeof srvAddr !== 'string');
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const node = db.createNode({
      name: 'orphan-test-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${aAddr.port}`,
      artex_password: 'pw',
    });
    db.setTaskStatusBaseline(node.id, '12', 'running', '');

    const resp = await fetch(`${baseUrl}/api/nodes/${encodeURIComponent(node.id)}/tasks/12/force-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'orphan close' }),
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'api_instant');
    assert.equal(body.completed, true);
    assert.equal(body.cancelled_intents, 2);
    assert.equal(body.orphan_intents_reconciled, 1);

    assert.ok(intentCalls.some((c) => c.intentId === '6001' && c.mode === 'soft'));
    assert.ok(intentCalls.some((c) => c.intentId === '6001' && c.mode === 'hard'));
    assert.ok(intentCalls.some((c) => c.intentId === '6002' && c.mode === 'soft'));
    assert.ok(intentCalls.some((c) => c.intentId === '6002' && c.mode === 'hard'));
    assert.deepEqual(reconciledCalls, [{ taskId: '12', intentIds: ['6002'] }]);

    for (let i = 0; i < 40; i++) {
      const logs = db.listStatusHookLogs(10);
      if (logs.some((l) => l.task_id === '12' && l.status === 'sent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs12 = db.listStatusHookLogs(10).filter((l) => l.task_id === '12');
    assert.equal(logs12.length, 1);
    assert.equal(logs12[0].rule_id, 'hook-running-to-done');
    assert.equal(logs12[0].status, 'sent');
    assert.equal(chatMessages.length, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

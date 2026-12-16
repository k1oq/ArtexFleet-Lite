import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';
import { buildSimpleXlsxBuffer } from '../xlsx-scope.js';

function makeEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-autowatch-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const config = {
    ...loadConfig(),
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    adminPassword: '',
  };
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  orchestrator.syncClusterQuiet = async () => {};
  orchestrator.collectSessionIndex = async () => ({ collected: 0, errors: [], sessions: [] });

  t.after(() => {
    tunnels.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addXlsx = (fileName: string, domains: string[]) => {
    const buf = buildSimpleXlsxBuffer(
      'Targets',
      ['domain'],
      domains.map((d) => [d]),
    );
    const id = crypto.randomUUID();
    const attDir = path.join(config.attachmentsDir, id);
    fs.mkdirSync(attDir, { recursive: true });
    const stored = path.join(attDir, fileName);
    fs.writeFileSync(stored, buf);
    return db.addAttachment({
      id,
      template_id: '',
      original_name: fileName,
      stored_path: stored,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    });
  };

  return { dir, masterKey, db, config, tunnels, client, orchestrator, addXlsx };
}

test('Anti-busy-node guard: never dispatches to running, queued, or paused nodes', async (t) => {
  const { db, client, orchestrator, addXlsx } = makeEnv(t);
  const nRun = db.createNode({ name: 'node-running', host: '10.0.0.1', ssh_user: 'root' });
  const nQueue = db.createNode({ name: 'node-queued', host: '10.0.0.2', ssh_user: 'root' });
  const nPause = db.createNode({ name: 'node-paused', host: '10.0.0.3', ssh_user: 'root' });
  for (const n of [nRun, nQueue, nPause]) {
    db.updateNodeRuntime(n.id, { status: 'running', artex_initialized: true });
  }

  const createdCalls: string[] = [];
  client.listTasks = async (node) => {
    if (node.id === nRun.id) return [{ id: '1', name: 'active-job', status: 'running' }];
    if (node.id === nQueue.id) return [{ id: '2', name: 'queued-job', status: 'queued' }];
    if (node.id === nPause.id) return [{ id: '3', name: 'paused-job', status: 'paused' }];
    return [];
  };
  client.createTask = async (node) => {
    createdCalls.push(node.name);
    return { id: '999' };
  };

  const a1 = addXlsx('wave1.xlsx', ['a.example.com']);
  const batch = db.createFileDispatchBatch({
    label: 'busy-check',
    paused_as_idle: false,
    auto_watch: true,
    config: {
      name_template: '{filename}',
      category: '',
      description_template: 'Audit {file}',
      goal_template: 'Audit targets from {file_path}',
      intercept_rules: [],
      credentials: [],
      source_task_ids: [],
      llm_template_ids: [],
      auto_sync_missing_llm: false,
      scope_mode: 'auto',
      parse_scope_from_file: true,
      timeout_seconds: 0,
      plan_heartbeat_seconds: 600,
      target_gate: false,
      target_gate_mode: 'off',
      seed_first_intent: false,
      llm_rotate: false,
      coverage_enabled: true,
      node_ids: [],
      tag_filter: '',
    },
    items: [{ attachment_id: a1.id, file_name: a1.original_name, size_bytes: a1.size_bytes }],
  });

  const res = await orchestrator.processFileDispatchBatch(batch.id);
  assert.equal(res.dispatched_now, 0);
  assert.equal(res.skipped_pending, 1);
  assert.equal(createdCalls.length, 0);
  assert.equal(res.batch.counts.pending, 1);
  assert.equal(res.batch.status, 'active');
});

test('TOCTOU pre-createTask guard: releases item back to pending if node becomes busy during upload', async (t) => {
  const { db, client, orchestrator, addXlsx } = makeEnv(t);
  const node = db.createNode({ name: 'node-race', host: '10.0.0.10', ssh_user: 'root' });
  db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

  let remoteTasks: Array<Record<string, unknown>> = [];
  const createdCalls: Array<{ node: string; name: string }> = [];

  client.listTasks = async () => remoteTasks;
  client.uploadChatFiles = async (_n, _tid, _seg, files) => {
    // Simulate an external task starting on this node AFTER initial idle probe, during file upload!
    remoteTasks = [{ id: '50', name: 'manual-urgent-task', status: 'running' }];
    return files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));
  };
  client.listLLMProfiles = async () => [];
  client.createTask = async (n, payload) => {
    createdCalls.push({ node: n.name, name: String(payload.name) });
    const id = String(100 + createdCalls.length);
    remoteTasks.push({ id, name: String(payload.name), status: 'running' });
    return { id };
  };
  client.addTaskScope = async () => {};

  const a1 = addXlsx('race-asset.xlsx', ['race.example.com']);
  const batch = db.createFileDispatchBatch({
    label: 'race-batch',
    paused_as_idle: false,
    auto_watch: true,
    config: {
      name_template: '{filename}',
      category: '',
      description_template: 'Audit {file}',
      goal_template: 'Audit targets from {file_path}',
      intercept_rules: [],
      credentials: [],
      source_task_ids: [],
      llm_template_ids: [],
      auto_sync_missing_llm: false,
      scope_mode: 'auto',
      parse_scope_from_file: true,
      timeout_seconds: 0,
      plan_heartbeat_seconds: 600,
      target_gate: false,
      target_gate_mode: 'off',
      seed_first_intent: false,
      llm_rotate: false,
      coverage_enabled: true,
      node_ids: [],
      tag_filter: '',
    },
    items: [{ attachment_id: a1.id, file_name: a1.original_name, size_bytes: a1.size_bytes }],
  });

  // First attempt: node became busy mid-upload -> MUST NOT call createTask, item MUST stay pending (NOT failed)!
  const first = await orchestrator.processFileDispatchBatch(batch.id);
  assert.equal(createdCalls.length, 0);
  assert.equal(first.dispatched_now, 0);
  assert.equal(first.batch.counts.pending, 1);
  assert.equal(first.batch.counts.failed, 0);
  assert.equal(first.batch.items[0].status, 'pending');
  assert.equal(first.batch.items[0].assigned_node_id, '');

  // Now the external task finishes and upload no longer injects a competing task -> next tick dispatches cleanly!
  remoteTasks = [{ id: '50', name: 'manual-urgent-task', status: 'done' }];
  client.uploadChatFiles = async (_n, _tid, _seg, files) =>
    files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));

  const tickCount = await orchestrator.tickAutoWatchFileBatches();
  assert.equal(tickCount, 1);
  assert.equal(createdCalls.length, 1);
  assert.equal(createdCalls[0].name, 'race-asset');
  const doneBatch = db.getFileDispatchBatch(batch.id)!;
  assert.equal(doneBatch.status, 'completed');
  assert.equal(doneBatch.counts.dispatched, 1);
  assert.equal(doneBatch.counts.pending, 0);
});

test('Post-dispatch visibility-lag guard prevents double-dispatch before ARTEX listTasks catches up', async (t) => {
  const { db, client, orchestrator, addXlsx } = makeEnv(t);
  const node = db.createNode({ name: 'node-laggy', host: '10.0.0.20', ssh_user: 'root' });
  db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

  // Simulate an ARTEX node whose listTasks() does NOT immediately show the newly created task!
  let visibleTasks: Array<Record<string, unknown>> = [];
  const createdIds: string[] = [];

  client.listTasks = async () => visibleTasks;
  client.uploadChatFiles = async (_n, _tid, _seg, files) =>
    files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));
  client.listLLMProfiles = async () => [];
  client.createTask = async () => {
    const id = String(200 + createdIds.length);
    createdIds.push(id);
    // Deliberately NOT pushing into visibleTasks yet!
    return { id };
  };
  client.addTaskScope = async () => {};

  const a1 = addXlsx('lag-1.xlsx', ['lag1.example.com']);
  const a2 = addXlsx('lag-2.xlsx', ['lag2.example.com']);
  const batch = db.createFileDispatchBatch({
    label: 'lag-batch',
    paused_as_idle: false,
    auto_watch: true,
    config: {
      name_template: '{filename}',
      category: '',
      description_template: 'Audit {file}',
      goal_template: 'Audit targets from {file_path}',
      intercept_rules: [],
      credentials: [],
      source_task_ids: [],
      llm_template_ids: [],
      auto_sync_missing_llm: false,
      scope_mode: 'auto',
      parse_scope_from_file: true,
      timeout_seconds: 0,
      plan_heartbeat_seconds: 600,
      target_gate: false,
      target_gate_mode: 'off',
      seed_first_intent: false,
      llm_rotate: false,
      coverage_enabled: true,
      node_ids: [],
      tag_filter: '',
    },
    items: [
      { attachment_id: a1.id, file_name: a1.original_name, size_bytes: a1.size_bytes },
      { attachment_id: a2.id, file_name: a2.original_name, size_bytes: a2.size_bytes },
    ],
  });

  // First dispatch sends lag-1.xlsx (id 200), but listTasks() still returns []
  const r1 = await orchestrator.processFileDispatchBatch(batch.id);
  assert.equal(r1.dispatched_now, 1);
  assert.deepEqual(createdIds, ['200']);

  // Immediate follow-up tick while listTasks() is still lagging MUST see recentDispatchGuard and NOT double-dispatch!
  const tickWhileLagging = await orchestrator.tickAutoWatchFileBatches();
  assert.equal(tickWhileLagging, 0);
  assert.deepEqual(createdIds, ['200']);

  // Once upstream listTasks() catches up and shows task #200 as done, lag-2.xlsx immediately dispatches!
  visibleTasks = [{ id: '200', name: 'lag-1', status: 'done' }];
  const tickAfterDone = await orchestrator.tickAutoWatchFileBatches();
  assert.equal(tickAfterDone, 1);
  assert.deepEqual(createdIds, ['200', '201']);
  assert.equal(db.getFileDispatchBatch(batch.id)!.status, 'completed');
});

test('Full-utilization auto-watch loop drains 5 files across 2 nodes with zero busy collisions and reconfigures scheduler', async (t) => {
  const { db, config, masterKey, tunnels, client, orchestrator, addXlsx } = makeEnv(t);
  // Turn OFF auto_sync_enabled to prove auto_watch file batches still activate fileWatchTimer via reconfigure()
  db.saveFleetSettings({ ...db.getFleetSettings(), auto_sync_enabled: false });

  const n1 = db.createNode({ name: 'artex-1', host: '10.0.1.1', ssh_user: 'root' });
  const n2 = db.createNode({ name: 'artex-2', host: '10.0.1.2', ssh_user: 'root' });
  db.updateNodeRuntime(n1.id, { status: 'running', artex_initialized: true });
  db.updateNodeRuntime(n2.id, { status: 'running', artex_initialized: true });

  const nodeTasks: Record<string, Array<{ id: string; name: string; status: string }>> = {
    [n1.id]: [],
    [n2.id]: [],
  };
  let seq = 1;

  client.listTasks = async (node) => nodeTasks[node.id] || [];
  client.uploadChatFiles = async (_n, _tid, _seg, files) =>
    files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));
  client.listLLMProfiles = async () => [];
  client.addTaskScope = async () => {};
  client.createTask = async (node, payload) => {
    const active = (nodeTasks[node.id] || []).filter((tk) => tk.status === 'running');
    assert.equal(active.length, 0, `BUG: createTask called on busy node ${node.name}!`);
    const id = String(seq++);
    nodeTasks[node.id].push({ id, name: String(payload.name), status: 'running' });
    return { id };
  };

  const scheduler = new AutoSyncScheduler(db, orchestrator);
  scheduler.start();
  t.after(() => scheduler.stop());

  const app = createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator, scheduler });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => srv.close());
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const files = [1, 2, 3, 4, 5].map((i) => addXlsx(`asset-${i}.xlsx`, [`t${i}.example.org`]));

  // Create batch via HTTP API with auto_watch=true
  const createRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'customer-loop-5',
      attachment_ids: files.map((f) => f.id),
      paused_as_idle: false,
      auto_watch: true,
      dedup_targets: true,
      dispatch_immediately: true,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as {
    batch: { id: string; status: string; auto_watch: boolean; counts: { dispatched: number; pending: number } };
    dispatched_now: number;
    skipped_pending: number;
  };
  assert.equal(created.dispatched_now, 2);
  assert.equal(created.skipped_pending, 3);
  assert.equal(created.batch.auto_watch, true);
  assert.equal(scheduler.getStatus().auto_watch_batches, 1);

  // Concurrent overlapping ticks while BOTH nodes are busy -> 0 dispatches!
  const busyTicks = await Promise.all([
    orchestrator.tickAutoWatchFileBatches(),
    orchestrator.processFileDispatchBatch(created.batch.id),
    orchestrator.processFileDispatchBatch(created.batch.id),
  ]);
  assert.equal(busyTicks[0], 0);
  assert.equal(busyTicks[1].dispatched_now, 0);
  assert.equal(busyTicks[2].dispatched_now, 0);

  // Node 1 finishes task #1 while Node 2 is still running -> simultaneous ticks feed ONLY 1 file to Node 1!
  nodeTasks[n1.id][0].status = 'done';
  const wave2 = await Promise.all([
    orchestrator.processFileDispatchBatch(created.batch.id),
    orchestrator.processFileDispatchBatch(created.batch.id),
    orchestrator.tickAutoWatchFileBatches(),
  ]);
  const wave2Total = wave2[0].dispatched_now + wave2[1].dispatched_now + wave2[2];
  assert.equal(wave2Total, 1);
  assert.equal(nodeTasks[n1.id].length, 2);
  assert.equal(nodeTasks[n2.id].length, 1);

  // Both nodes finish -> next tick feeds files #4 and #5, completing the entire queue!
  nodeTasks[n1.id][1].status = 'done';
  nodeTasks[n2.id][0].status = 'done';
  const wave3 = await scheduler.tickFileWatch();
  assert.equal(wave3, 2);

  const finalBatch = db.getFileDispatchBatch(created.batch.id)!;
  assert.equal(finalBatch.status, 'completed');
  assert.equal(finalBatch.counts.dispatched, 5);
  assert.equal(finalBatch.counts.pending, 0);
  assert.equal(finalBatch.counts.failed, 0);
  assert.equal(scheduler.getStatus().auto_watch_batches, 0);
});

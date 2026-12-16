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
import {
  FleetOrchestrator,
  runWithConcurrency,
  selectWorkerIntentsForCredentialSync,
} from '../deployer.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

test('runWithConcurrency caps concurrent workers and isolates per-item failures', async () => {
  const items = [0, 1, 2, 3, 4, 5, 6];
  let active = 0;
  let peak = 0;
  const completed: number[] = [];
  const failed: number[] = [];

  await runWithConcurrency(
    items,
    3,
    async (item) => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 15));
      try {
        if (item === 2 || item === 5) {
          throw new Error(`boom-${item}`);
        }
        completed.push(item);
      } finally {
        active--;
      }
    },
    (item) => {
      failed.push(item);
    },
  );

  assert.ok(peak <= 3 && peak >= 2);
  assert.deepEqual(completed.sort((a, b) => a - b), [0, 1, 3, 4, 6]);
  assert.deepEqual(failed.sort((a, b) => a - b), [2, 5]);
});

test('batch dispatch mirrors group attachments into sandbox task workspace and stays non-fatal on legacy nodes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-deployer-sandbox-'));
  const attachmentsDir = path.join(dir, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: dir,
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir,
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };

  const makeMockNode = async (rejectTaskUpload: boolean) => {
    const uploads: Array<{ scope: string; id: string }> = [];
    const createdDescriptions: string[] = [];
    let nextId = 10;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (u.pathname === '/api/auth/login') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ token: 'tok' }));
          return;
        }
        if (u.pathname === '/api/chat/upload') {
          const scope = u.searchParams.get('scope') || '';
          const id = u.searchParams.get('id') || '';
          uploads.push({ scope, id });
          if (scope === 'task' && rejectTaskUpload) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'legacy scope=task unsupported' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              attachments: [
                {
                  name: 'scope-list.xlsx',
                  path: 'uploads/scope-list.xlsx',
                  abs:
                    scope === 'task'
                      ? `/app/data/tasks/${id}/main/uploads/scope-list.xlsx`
                      : '/app/data/drafts/staging/uploads/scope-list.xlsx',
                  size: 64,
                },
              ],
            }),
          );
          return;
        }
        if (u.pathname === '/api/tasks' && req.method === 'POST') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { description?: string };
          createdDescriptions.push(String(body.description || ''));
          nextId++;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: nextId, status: 'running' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    return { srv, port, uploads, createdDescriptions };
  };

  const sandboxNodeSrv = await makeMockNode(false);
  const legacyNodeSrv = await makeMockNode(true);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  try {
    const storedPath = path.join(attachmentsDir, 'scope-list.xlsx');
    fs.writeFileSync(storedPath, Buffer.from('dummy-xlsx-content', 'utf8'));
    const att = db.addAttachment({
      id: crypto.randomUUID(),
      template_id: '',
      original_name: 'scope-list.xlsx',
      stored_path: storedPath,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: 18,
      sha256: 'abc',
    });

    const nSandbox = db.createNode({
      name: 'sandbox-node',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: sandboxNodeSrv.port,
      artex_url: `http://127.0.0.1:${sandboxNodeSrv.port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });
    const nLegacy = db.createNode({
      name: 'legacy-node',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: legacyNodeSrv.port,
      artex_url: `http://127.0.0.1:${legacyNodeSrv.port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });

    const job = orchestrator.startBatchDispatchJob({
      strategy: 'broadcast',
      scope_mode: 'auto',
      node_ids: [nSandbox.id, nLegacy.id],
      targets_text: 'target.example.com',
      attachment_ids: [att.id],
      description_template: 'Assess {target}',
      goal_template: 'Verify target.example.com and report findings.',
    });

    for (let i = 0; i < 60; i++) {
      const cur = db.getJob(job.id);
      if (cur && cur.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const doneJob = db.getJob(job.id);
    assert.equal(doneJob?.status, 'completed');
    assert.ok(sandboxNodeSrv.uploads.some((u) => u.scope === 'staging'));
    assert.ok(sandboxNodeSrv.uploads.some((u) => u.scope === 'task' && u.id === '11'));
    assert.match(sandboxNodeSrv.createdDescriptions[0] || '', /\/workspace\/main\/uploads\/scope-list\.xlsx/);

    // Legacy node rejected scope=task (404), yet dispatch still succeeded cleanly
    assert.ok(legacyNodeSrv.uploads.some((u) => u.scope === 'staging'));
    assert.ok(legacyNodeSrv.uploads.some((u) => u.scope === 'task' && u.id === '11'));
  } finally {
    sandboxNodeSrv.srv.close();
    legacyNodeSrv.srv.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectWorkerIntentsForCredentialSync prioritizes running -> unarchived -> recent archived and skips open', () => {
  const intents = [
    { id: 1, state: 'done', updated_at: '2026-12-07T01:00:00Z' },
    { id: 2, state: 'done', updated_at: '2026-12-07T02:00:00Z' },
    { id: 3, state: 'exhausted', updated_at: '2026-12-07T03:00:00Z' },
    { id: 4, state: 'done', updated_at: '2026-12-07T04:00:00Z' },
    { id: 5, state: 'done', updated_at: '2026-12-07T05:00:00Z' },
    { id: 6, state: 'done', updated_at: '2026-12-07T06:00:00Z' },
    { id: 7, state: 'open', updated_at: '2026-12-07T07:00:00Z' },
    { id: 8, state: 'running', updated_at: '2026-12-07T06:30:00Z' },
    { id: 9, state: 'exhausted', updated_at: '2026-12-07T05:30:00Z' },
  ];
  const archived = new Set(['intent:1', 'intent:2', 'intent:4', 'intent:5', 'intent:6']);
  const picked = selectWorkerIntentsForCredentialSync(intents, archived, 6);
  // 1) running #8, 2) unarchived #9 then #3 (newest first), 3) recent archived #6, #5, #4 (capped at maxIntents=6); open #7 skipped
  assert.deepEqual(picked, ['8', '9', '3', '6', '5', '4']);
});

test('collectSessionIndex syncs task_credentials, planner/worker lazy transcripts, and snapshot findings into cluster credential pool', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cred-sync-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: dir,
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

  const planKey = 'sk-ant-' + 'api03-PlannerCapturedKey1111222233334444';
  const workerKey = 'sk-proj-' + 'WorkerLazyDetailKey5555666677778888';
  const findingKey = 'AIza' + 'SyFindingEvidenceKey123456789012345';
  let workerDetailFetchCount = 0;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (u.pathname === '/api/auth/login') return json(200, { token: 'tok' });
    if (u.pathname === '/api/tasks') {
      return json(200, [{ id: 1, name: 'S1-B02', status: 'created', goal: 'collect llm keys' }]);
    }
    if (u.pathname === '/api/intercept/pending') return json(200, []);
    if (u.pathname === '/api/exploration/main-sessions') return json(200, { sessions: [], current: 0 });
    if (u.pathname === '/api/exploration/tokens') return json(200, { total: { input_tokens: 100, output_tokens: 20 } });
    if (u.pathname === '/api/exploration/nodes') return json(200, { items: [] });
    if (u.pathname === '/api/exploration/intents') {
      return json(200, {
        items: [
          { id: 15, state: 'running', updated_at: '2026-12-07T06:00:00Z' },
          { id: 16, state: 'open', updated_at: '2026-12-07T06:01:00Z' },
        ],
        has_more: false,
      });
    }
    if (u.pathname === '/api/tasks/1/credentials') {
      return json(200, [
        {
          id: 1,
          domain: 'app.datacaptive.com',
          username: 'admin@datacaptive.test',
          password: 'AdminPass#2026',
          source: 'agent',
          note: 'self-registered admin',
        },
      ]);
    }
    if (u.pathname === '/api/exploration/activity/history') {
      const session = u.searchParams.get('session') || 'main';
      if (session === 'main') {
        return json(200, { items: [], snapshot_cursor: 502, earliest_cursor: 0, has_more: false });
      }
      if (session === 'plan') {
        return json(200, {
          items: [
            {
              seq: 401,
              worker: 'planner',
              kind: 'text',
              ts: '2026-12-07T05:50:00Z',
              summary: `Planner found ${planKey}`,
              detail: '',
            },
          ],
          snapshot_cursor: 502,
          earliest_cursor: 401,
          has_more: false,
        });
      }
      if (session === 'intent:15') {
        return json(200, {
          items: [
            {
              seq: 502,
              worker: 'work#2',
              intent_id: 15,
              kind: 'tool_result',
              ts: '2026-12-07T06:00:05Z',
              summary: '<<<UNTRUSTED_OUTPUT>>>',
              detail: '',
            },
          ],
          snapshot_cursor: 502,
          earliest_cursor: 502,
          has_more: false,
        });
      }
    }
    if (u.pathname === '/api/exploration/activity/401') {
      return json(200, { detail: `Planner verified live key: ${planKey}` });
    }
    if (u.pathname === '/api/exploration/activity/502') {
      workerDetailFetchCount++;
      return json(200, { detail: `OPENAI_API_KEY=${workerKey}\nbase_url=https://api.openai.com/v1` });
    }
    return json(200, {});
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const apiServer = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator }).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => apiServer.once('listening', resolve));
  const apiPort = (apiServer.address() as { port: number }).port;

  try {
    const node = db.createNode({
      name: 'sandbox-latest-node',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: port,
      artex_url: `http://127.0.0.1:${port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 1, name: 'S1-B02', status: 'created' }],
      findings: [
        {
          id: 9,
          task_id: 1,
          severity: 'high',
          name: 'Exposed Gemini Key in Source Map',
          evidence: `GOOGLE_API_KEY=${findingKey}`,
        },
      ],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const first = await orchestrator.collectSessionIndex([node.id], { includeCredentials: true });
    assert.deepEqual(first.errors, []);
    assert.equal(workerDetailFetchCount, 1);

    // Cluster-wide /api/sessions/highlights (no node_id/task_id filter) must surface ALL 4 sources!
    const hlRes = await fetch(`http://127.0.0.1:${apiPort}/api/sessions/highlights`, {
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(hlRes.status, 200);
    const hl = (await hlRes.json()) as {
      credentials: Array<{ source: string; domain: string; secret: string; note: string }>;
    };
    assert.ok(
      hl.credentials.some((c) => c.source === 'task_credentials' && c.domain === 'app.datacaptive.com'),
      'Structured task_credentials must appear in cluster-wide credential pool',
    );
    assert.ok(
      hl.credentials.some((c) => c.secret === planKey),
      'Planner channel key must be captured',
    );
    assert.ok(
      hl.credentials.some((c) => c.secret === workerKey),
      'Worker intent lazy tool_result key must be captured',
    );
    assert.ok(
      hl.credentials.some((c) => c.secret === findingKey),
      'Confirmed snapshot finding key must be captured as safety net',
    );

    // Second collect pass must NOT re-fetch already-cached lazy detail seq=502
    await orchestrator.collectSessionIndex([node.id], { includeCredentials: true });
    assert.equal(workerDetailFetchCount, 1);

    // Collect pass with includeCredentials=false must preserve previously synced structured credentials
    await orchestrator.collectSessionIndex([node.id], { includeCredentials: false });
    const cachedSession = db.listSessionIndex({ nodeId: node.id, taskId: '1' })[0];
    assert.equal(cachedSession.credentials?.length, 1);
    assert.equal(cachedSession.credentials?.[0]?.domain, 'app.datacaptive.com');
  } finally {
    apiServer.close();
    apiServer.closeAllConnections?.();
    srv.close();
    srv.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

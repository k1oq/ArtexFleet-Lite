import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import {
  appendSandboxAttachmentHints,
  deriveTaskRelativeAttachmentPath,
  formatAttachmentsDescriptionBlock,
} from '../phase3.js';
import { createApiApp } from '../routes.js';
import {
  isV03LiteNode,
  isV03VersionTag,
  isV07PlusVersionTag,
  renderArtexEnv,
  renderImageComposeYaml,
  renderSelinuxOverlayYaml,
  renderV04BundleComposeYaml,
  resolveDeployArch,
} from '../templates.js';
import { TunnelManager } from '../tunnel.js';

test('v03_lite env, 2-container compose (pgdata_v03), SELinux overlay, and arch helpers work cleanly', () => {
  assert.equal(isV03VersionTag('v0.3.15'), true);
  assert.equal(isV03VersionTag('0.3.15-tools'), true);
  assert.equal(isV03VersionTag('0.4.8'), true);
  assert.equal(isV03VersionTag('v0.4.8'), true);
  assert.equal(isV03VersionTag('v0.7.2'), false);
  assert.equal(isV07PlusVersionTag('v0.7.2'), true);
  assert.equal(isV07PlusVersionTag('v0.3.15'), false);
  assert.equal(isV07PlusVersionTag('0.4.8'), false);

  assert.equal(resolveDeployArch('v03_lite', 'latest'), 'v03_lite');
  assert.equal(resolveDeployArch(undefined, 'v0.3.15'), 'v03_lite');
  assert.equal(resolveDeployArch(undefined, 'v0.4.8'), 'v03_lite');
  assert.equal(resolveDeployArch(undefined, 'latest'), 'v07_sandbox');

  assert.equal(isV03LiteNode({ deploy_arch: 'v03_lite', artex_version: '' }), true);
  assert.equal(isV03LiteNode({ deploy_arch: 'v07_sandbox', artex_version: '0.3.15' }), true);
  assert.equal(isV03LiteNode({ deploy_arch: 'v07_sandbox', artex_version: '0.4.8' }), true);
  assert.equal(isV03LiteNode({ deploy_arch: 'v07_sandbox', artex_version: '0.7.2' }), false);

  const v04Compose = renderV04BundleComposeYaml();
  assert.ok(v04Compose.includes('image: ${ARTEX_RUNTIME_IMAGE:-artex-fleet-runtime:v1}'));
  assert.ok(v04Compose.includes('ARTEX_GATE: ${ARTEX_GATE:-off}'));
  assert.ok(v04Compose.includes('ARTEX_LISTEN_ADDR: ${ARTEX_LISTEN_ADDR:-0.0.0.0:8787}'));
  assert.ok(v04Compose.includes('ARTEX_KB_DIR: /app/redteam'));
  assert.ok(v04Compose.includes('./keys/jwt.key:/app/jwt.key'));
  assert.ok(v04Compose.includes('./bundle/redteam:/app/redteam'));
  assert.equal(v04Compose.includes('./bundle/redteam:/app/redteam:ro'), false);
  assert.ok(v04Compose.includes('pgdata_v03:'));
  assert.ok(v04Compose.includes('mem_limit: ${ARTEX_MEM_LIMIT:-6963m}'));

  const env = renderArtexEnv({
    postgresPassword: 'p@ss$word:1',
    runnerToken: 'unused-runner-token',
    deployArch: 'v03_lite',
    imageTag: 'v0.3.15',
  });
  assert.equal(env.includes('\r'), false);
  assert.ok(env.includes('POSTGRES_PASSWORD=p@ss$$word:1\n'));
  assert.ok(env.includes('ARTEX_PG_DSN=postgres://artex:p%40ss%24word%3A1@postgres:5432/artex?sslmode=disable\n'));
  assert.ok(env.includes('ARTEX_IMAGE_TAG=v0.3.15\n'));
  assert.ok(env.includes('ARTEX_TAG=v0.3.15\n'));
  assert.equal(env.includes('ARTEX_SANDBOX'), false);
  assert.equal(env.includes('ARTEX_RUNNER_TOKEN'), false);

  const redacted = renderArtexEnv({
    postgresPassword: 'secret-pg-password',
    runnerToken: 'secret-runner',
    deployArch: 'v03_lite',
    anthropicApiKey: 'sk-ant-real',
    redactSecrets: true,
  });
  assert.equal(redacted.includes('secret-pg-password'), false);
  assert.equal(redacted.includes('sk-ant-real'), false);
  assert.ok(redacted.includes('ARTEX_PG_DSN=postgres://artex:<REDACTED>@postgres:5432/artex?sslmode=disable'));

  const compose = renderImageComposeYaml({
    imagePrefix: 'ghcr.io/qwqcool/artex/',
    imageTag: 'v0.3.15',
    deployArch: 'v03_lite',
  });
  assert.ok(compose.includes('image: ghcr.io/qwqcool/artex:${ARTEX_IMAGE_TAG:-v0.3.15}'));
  assert.ok(compose.includes('pgdata_v03:/var/lib/postgresql/data'));
  assert.ok(compose.includes('volumes:\n  pgdata_v03:\n'));
  assert.ok(compose.includes('ARTEX_PG_DSN:'));
  assert.ok(compose.includes('- ./data:/app/data'));
  assert.ok(compose.includes('- ./skills:/app/skills'));
  const [, pgSection = '', artexSection = ''] = compose.split(/\n  (?:postgres|artex):\n/);
  assert.ok(pgSection.includes('mem_limit: ${POSTGRES_MEM_LIMIT:-1536m}'));
  assert.ok(pgSection.includes('memswap_limit: ${POSTGRES_MEMSWAP_LIMIT:-2048m}'));
  assert.equal(pgSection.includes('6963m'), false);
  assert.ok(artexSection.includes('mem_limit: ${ARTEX_MEM_LIMIT:-6963m}'));
  assert.ok(artexSection.includes('memswap_limit: ${ARTEX_MEMSWAP_LIMIT:-7168m}'));
  assert.equal(compose.includes('artex-runner'), false);
  assert.equal(compose.includes('artex-worker'), false);
  assert.equal(compose.includes('artex-egress-proxy'), false);
  assert.equal(compose.includes('./keys:/app/keys'), false);
  assert.equal(compose.includes('\n  pgdata:\n'), false);

  const selinuxV03 = renderSelinuxOverlayYaml('v03_lite');
  assert.equal(selinuxV03.includes('./keys:/app/keys:Z'), false);
  assert.ok(selinuxV03.includes('./data:/app/data:Z'));
  assert.ok(renderSelinuxOverlayYaml('v07_sandbox').includes('./keys:/app/keys:Z'));
});

test('v03_lite non-sandbox attachment prompts omit /workspace/main/uploads and emit uploads/<name>', () => {
  assert.equal(deriveTaskRelativeAttachmentPath('/app/data/drafts/1/uploads/targets.xlsx'), 'uploads/targets.xlsx');
  const uploaded = [
    { name: 'targets.xlsx', path: 'uploads/targets.xlsx', abs: '/app/data/drafts/g0/uploads/targets.xlsx' },
  ];
  const block = formatAttachmentsDescriptionBlock(uploaded, { sandbox: false });
  assert.ok(block.includes('/app/data/drafts/g0/uploads/targets.xlsx'));
  assert.ok(block.includes('uploads/targets.xlsx'));
  assert.ok(block.includes('../uploads/targets.xlsx'));
  assert.equal(block.includes('/workspace/main/uploads/'), false);

  const hinted = appendSandboxAttachmentHints(
    '请直接读取 /app/data/drafts/g0/uploads/targets.xlsx 执行验证',
    uploaded,
    { sandbox: false },
  );
  assert.ok(hinted.includes('任务工作区内附件相对路径'));
  assert.ok(hinted.includes('- targets.xlsx: uploads/targets.xlsx'));
  assert.ok(hinted.includes('../uploads/targets.xlsx'));
  assert.equal(hinted.includes('/workspace/main/uploads/'), false);
  assert.equal(appendSandboxAttachmentHints(hinted, uploaded, { sandbox: false }), hinted);
});

test('FleetDB migrates legacy nodes table to add deploy_arch and persists custom_deploy_arch', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-v03-db-'));
  const dbFile = path.join(tmpDir, 'legacy.db');
  const masterKey = crypto.randomBytes(32);

  // Create a legacy nodes table without deploy_arch
  const raw = new DatabaseSync(dbFile);
  raw.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      ssh_port INTEGER NOT NULL DEFAULT 22,
      ssh_user TEXT NOT NULL DEFAULT 'root',
      auth_type TEXT NOT NULL DEFAULT 'password',
      ssh_password_enc TEXT NOT NULL DEFAULT '',
      ssh_private_key_enc TEXT NOT NULL DEFAULT '',
      ssh_passphrase_enc TEXT NOT NULL DEFAULT '',
      use_sudo INTEGER NOT NULL DEFAULT 0,
      sudo_password_enc TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      deploy_dir TEXT NOT NULL DEFAULT '/opt/artex',
      deploy_mode TEXT NOT NULL DEFAULT 'image',
      artex_bind_addr TEXT NOT NULL DEFAULT '127.0.0.1',
      artex_port INTEGER NOT NULL DEFAULT 8787,
      artex_url TEXT NOT NULL DEFAULT '',
      access_mode TEXT NOT NULL DEFAULT 'tunnel',
      status TEXT NOT NULL DEFAULT 'unknown',
      os_info_json TEXT NOT NULL DEFAULT '{}',
      docker_info_json TEXT NOT NULL DEFAULT '{}',
      artex_version TEXT NOT NULL DEFAULT '',
      artex_initialized INTEGER NOT NULL DEFAULT 0,
      artex_password_enc TEXT NOT NULL DEFAULT '',
      artex_jwt_enc TEXT NOT NULL DEFAULT '',
      postgres_password_enc TEXT NOT NULL DEFAULT '',
      runner_token_enc TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO nodes (id, name, host, created_at, updated_at)
    VALUES ('legacy-1', 'legacy-node', '10.10.0.1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  `);
  raw.close();

  const db = new FleetDB(dbFile, masterKey);
  try {
    const legacy = db.getNode('legacy-1');
    assert.equal(legacy?.deploy_arch, 'v07_sandbox');

    const v03 = db.createNode({
      name: 'hinln-node',
      host: '10.10.0.2',
      deploy_arch: 'v03_lite',
    });
    assert.equal(v03.deploy_arch, 'v03_lite');

    const updated = db.updateNode('legacy-1', { deploy_arch: 'v03_lite' });
    assert.equal(updated?.deploy_arch, 'v03_lite');

    db.updateNodeRuntime('legacy-1', { deploy_arch: 'v07_sandbox' });
    assert.equal(db.getNode('legacy-1')?.deploy_arch, 'v07_sandbox');

    assert.equal(db.getFleetSettings().custom_deploy_arch, 'v07_sandbox');
    const savedSettings = db.saveFleetSettings({ custom_deploy_arch: 'v03_lite' });
    assert.equal(savedSettings.custom_deploy_arch, 'v03_lite');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hinln v0.3.15 simulated node: password-only init, 404 batch-decide & context-summary fallbacks, gate-cookie report, and deploy preview', async () => {
  let initialized = false;
  let lastInitPayload: Record<string, unknown> | null = null;
  const decidedLog: Array<{ id: string; decision: string }> = [];

  // Simulated Nginx single-segment gate cookie (`artex_gate=gatev03`) forwarding to v0.3.15 backend
  const mockV03 = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const cookie = String(req.headers.cookie || '');
    let apiPath = '';

    if (url.pathname === '/gatev03' || url.pathname.startsWith('/gatev03/')) {
      // Simulate Nginx stripping subpath ONLY when root /api/* is requested with gate cookie
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('nginx subpath shell');
      return;
    }
    if (!cookie.includes('artex_gate=gatev03')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing gate cookie' }));
      return;
    }
    apiPath = url.pathname;

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && apiPath === '/api/health') {
      send(200, { ok: true, version: '0.3.15' });
      return;
    }
    if (req.method === 'GET' && apiPath === '/api/auth/status') {
      send(200, { initialized });
      return;
    }
    if (req.method === 'POST' && apiPath === '/api/auth/init') {
      lastInitPayload = jsonBody;
      initialized = true;
      send(200, { token: 'v03-jwt-token' });
      return;
    }
    if (req.method === 'POST' && apiPath === '/api/auth/login') {
      send(200, { token: 'v03-jwt-token' });
      return;
    }
    if (req.method === 'GET' && apiPath === '/api/stats') {
      send(200, { total_tasks: 0 });
      return;
    }
    if (req.method === 'GET' && apiPath === '/api/tasks') {
      send(200, { tasks: [] });
      return;
    }
    if (req.method === 'GET' && apiPath === '/api/llm/context/summary') {
      send(404, { error: '404 page not found' });
      return;
    }
    if (req.method === 'POST' && apiPath === '/api/intercept/pending/batch-decide') {
      send(404, { error: '404 page not found' });
      return;
    }
    const decideMatch = apiPath.match(/^\/api\/intercept\/pending\/(\d+)\/decide$/);
    if (req.method === 'POST' && decideMatch) {
      const pid = decideMatch[1];
      if (pid === '12') {
        send(409, { error: 'already decided' });
        return;
      }
      decidedLog.push({ id: pid, decision: String(jsonBody.decision || '') });
      send(200, { ok: true });
      return;
    }
    if (req.method === 'GET' && apiPath === '/api/report') {
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(`# Report for Task ${url.searchParams.get('task')}`);
      return;
    }
    send(404, { error: 'unhandled route' });
  });

  mockV03.listen(0, '127.0.0.1');
  await once(mockV03, 'listening');
  const v03Addr = mockV03.address();
  assert.ok(v03Addr && typeof v03Addr !== 'string');
  const v03Url = `http://127.0.0.1:${v03Addr.port}/gatev03/`;

  const masterKey = crypto.randomBytes(32);
  const config = { ...loadConfig(), adminPassword: crypto.randomUUID() };
  const db = new FleetDB(':memory:', masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const apiServer = app.listen(0, '127.0.0.1');

  try {
    await once(apiServer, 'listening');
    const apiAddr = apiServer.address();
    assert.ok(apiAddr && typeof apiAddr !== 'string');
    const apiBase = `http://127.0.0.1:${apiAddr.port}/api`;

    const loginRes = await fetch(`${apiBase}/panel-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: config.adminPassword }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 1. Deploy preview for v03_lite
    const prevRes = await fetch(`${apiBase}/deploy/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deploy_mode: 'image', deploy_arch: 'v03_lite' }),
    });
    assert.equal(prevRes.status, 200);
    const prev = (await prevRes.json()) as {
      env_preview: string;
      compose_preview: string;
      selinux_overlay: string;
    };
    assert.ok(prev.env_preview.includes('ARTEX_PG_DSN='));
    assert.ok(prev.compose_preview.includes('pgdata_v03:'));
    assert.equal(prev.compose_preview.includes('artex-runner'), false);
    assert.equal(prev.selinux_overlay.includes('keys'), false);

    // 2. Connect URL auto-detects v0.3.15 -> deploy_arch = 'v03_lite'
    const connRes = await fetch(`${apiBase}/nodes/batch-connect-url`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ urls_text: v03Url }),
    });
    assert.equal(connRes.status, 200);
    const connJson = (await connRes.json()) as {
      results: Array<{ ok: boolean; node: { id: string; deploy_arch: string; artex_version: string } }>;
    };
    assert.equal(connJson.results[0].ok, true);
    assert.equal(connJson.results[0].node.artex_version, '0.3.15');
    assert.equal(connJson.results[0].node.deploy_arch, 'v03_lite');

    const node = db.getNode(connJson.results[0].node.id)!;

    // 3. Password-only authInit without setup_token
    const jwt = await artexClient.authInit(node, null, 'StrongPass123!');
    assert.equal(jwt, 'v03-jwt-token');
    assert.deepEqual(lastInitPayload, { password: 'StrongPass123!' });
    assert.equal('setup_token' in (lastInitPayload || {}), false);

    // 4. 404 context summary returns empty structure smoothly
    const ctx = await artexClient.getTaskLLMContextSummary(node, '7', 30);
    assert.deepEqual(ctx, { enabled: false, by_worker_model: [], top_tasks: [] });

    // 5. 404 batchDecideIntercepts falls back to single decide with per-item isolation
    const batchOut = await artexClient.batchDecideIntercepts(node, [11, 12, 13], 'allowed');
    assert.equal(batchOut.fallback, 'single');
    assert.equal(batchOut.decided, 2);
    assert.equal(batchOut.failed, 1);
    assert.deepEqual(decidedLog, [
      { id: '11', decision: 'allowed' },
      { id: '13', decision: 'allowed' },
    ]);

    // 6. getTaskReport sends artex_gate cookie on subpath-gated node
    const reportMd = await artexClient.getTaskReport(node, '7');
    assert.equal(reportMd, '# Report for Task 7');

    // 7. Builtin broadcast presets align with 0.4.8 read-only harvest contracts / ../uploads without deprecated/v0.7-only identifiers
    const presets = FleetDB.buildDefaultBroadcastTemplates();
    const joinedPresets = presets.map((p) => p.content).join('\n');
    assert.ok(joinedPresets.includes('node_detail'));
    assert.ok(joinedPresets.includes('../uploads/'));
    assert.equal(joinedPresets.includes('list_credentials'), false);
    assert.equal(joinedPresets.includes('record_fact'), false);
    assert.equal(joinedPresets.includes('task_credentials'), false);
    assert.equal(joinedPresets.includes('/workspace/main/uploads/'), false);
  } finally {
    apiServer.close();
    mockV03.close();
    tunnels.closeAll();
    db.close();
  }
});

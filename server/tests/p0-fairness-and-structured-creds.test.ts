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
import {
  FleetOrchestrator,
  isTopPriorityShardFileName,
  orderIdleStatusesForFairDispatch,
  type NodeDispatchFairnessStats,
} from '../deployer.js';
import { extractCredentialsAndKeys } from '../phase3.js';
import { TunnelManager } from '../tunnel.js';
import type { NodeIdleStatus, NodePublic, SessionIndexRecord } from '../types.js';

function makeIdleStatus(nodeId: string, nodeName = nodeId): NodeIdleStatus {
  return {
    node_id: nodeId,
    node_name: nodeName,
    reachable: true,
    is_idle: true,
    running_count: 0,
    queued_count: 0,
    paused_count: 0,
    total_tasks: 0,
    next_seq: 1,
    in_flight: false,
    reason: '空闲',
    error: '',
  };
}

function makeNodePublic(id: string, name: string, artexVersion: string): NodePublic {
  return {
    id,
    name,
    host: '127.0.0.1',
    ssh_port: 22,
    ssh_user: 'root',
    auth_type: 'password',
    tags: [],
    deploy_dir: '/opt/artex',
    deploy_mode: 'image',
    deploy_arch: 'v03_lite',
    artex_bind_addr: '127.0.0.1',
    artex_port: 8787,
    artex_url: 'http://127.0.0.1:8787',
    access_mode: 'direct',
    status: 'running',
    os_info: {},
    docker_info: {},
    artex_version: artexVersion,
    artex_initialized: true,
    has_ssh_password: false,
    has_ssh_private_key: false,
    has_ssh_passphrase: false,
    use_sudo: false,
    has_sudo_password: false,
    has_artex_password: true,
    has_artex_jwt: false,
    last_seen_at: '',
    last_error: '',
    created_at: '',
    updated_at: '',
  };
}

interface MockFairNode {
  name: string;
  version: string;
  server: http.Server;
  url: string;
  tasks: Array<{ id: number; name: string; status: string }>;
}

async function startMockFairNode(name: string, version: string): Promise<MockFairNode> {
  const state: MockFairNode = {
    name,
    version,
    server: null as unknown as http.Server,
    url: '',
    tasks: [],
  };
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sendJson = (code: number, obj: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (url === '/api/health') return sendJson(200, { ok: true, version: state.version });
      if (url === '/api/auth/status') return sendJson(200, { initialized: true });
      if (url === '/api/auth/login') return sendJson(200, { token: 'mock-jwt' });
      if (url === '/api/llm/profiles') {
        return sendJson(200, [{ id: 1, name: 'mock-llm', provider: 'openai', model: 'gpt-4o', is_active: true }]);
      }
      if (url === '/api/tasks' && req.method === 'GET') {
        return sendJson(200, { tasks: state.tasks });
      }
      if (url.startsWith('/api/chat/upload') && req.method === 'POST') {
        return sendJson(200, {
          files: [{ name: 'sheet.csv', path: '/app/data/staging/sheet.csv', abs: '/app/data/staging/sheet.csv', size: 32 }],
        });
      }
      if (url === '/api/tasks' && req.method === 'POST') {
        const body = raw ? (JSON.parse(raw) as { name?: string }) : {};
        const id = state.tasks.length + 1;
        state.tasks.push({ id, name: String(body.name || `task-${id}`), status: 'running' });
        return sendJson(201, { id, name: body.name, status: 'running' });
      }
      sendJson(200, { ok: true });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  state.server = server;
  state.url = `http://127.0.0.1:${addr.port}`;
  return state;
}

function seedCsvAttachment(db: FleetDB, attachDir: string, fileName: string, domain: string) {
  const attId = crypto.randomUUID();
  const storedPath = path.join(attachDir, `${attId}-${fileName}`);
  const buf = Buffer.from(`domain\n${domain}\n`, 'utf8');
  fs.writeFileSync(storedPath, buf);
  return db.addAttachment({
    id: attId,
    template_id: '',
    original_name: fileName,
    stored_path: storedPath,
    mime_type: 'text/csv',
    size_bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  });
}

test('P0-1: isTopPriorityShardFileName and orderIdleStatusesForFairDispatch rotate cohorts and prevent P01 starvation', () => {
  assert.equal(isTopPriorityShardFileName('2026-12-16_B01_P01of05.xlsx'), true);
  assert.equal(isTopPriorityShardFileName('B01_P1of3.csv'), true);
  assert.equal(isTopPriorityShardFileName('2026-12-16_B01_P02of05.xlsx'), false);

  const statuses = [
    makeIdleStatus('std-1', 'std-1'),
    makeIdleStatus('std-2', 'std-2'),
    makeIdleStatus('star-1', 'star-1'),
    makeIdleStatus('star-2', 'star-2'),
  ];
  const nodeMap = new Map<string, NodePublic>([
    ['std-1', makeNodePublic('std-1', 'std-1', '0.4.8')],
    ['std-2', makeNodePublic('std-2', 'std-2', '0.4.8')],
    ['star-1', makeNodePublic('star-1', 'star-1', 'v0.3.21-star')],
    ['star-2', makeNodePublic('star-2', 'star-2', 'v0.3.21-star')],
  ]);

  // Cold start: star & std cohorts must interleave rather than clustering by created_at DESC.
  const emptyStats = new Map<string, NodeDispatchFairnessStats>();
  const cold = orderIdleStatusesForFairDispatch(statuses, emptyStats, new Map(), new Map(), 0, nodeMap);
  assert.deepEqual(
    cold.map((s) => s.node_id),
    ['star-1', 'std-1', 'star-2', 'std-2'],
  );

  // Cursor rotates tie-breaking cleanly when timestamps are equal.
  const rotated = orderIdleStatusesForFairDispatch(statuses, emptyStats, new Map(), new Map(), 1, nodeMap);
  assert.deepEqual(
    rotated.map((s) => s.node_id),
    ['std-1', 'star-2', 'std-2', 'star-1'],
  );

  // A node that already received a recent P01/top shard must trail nodes that never got P01,
  // even if the non-P01 nodes received an overall newer P02/P03 dispatch.
  const memAny = new Map<string, number>([
    ['star-1', 1000],
    ['std-1', 2000],
    ['star-2', 3000],
    ['std-2', 4000],
  ]);
  const memTop = new Map<string, number>([
    ['star-1', 1000],
    ['std-1', 2500],
  ]);
  const ordered = orderIdleStatusesForFairDispatch(statuses, emptyStats, memAny, memTop, 0, nodeMap);
  assert.deepEqual(
    ordered.map((s) => s.node_id),
    ['star-2', 'std-2', 'star-1', 'std-1'],
  );
});

test('P0-1: fireStackToIdleNodes distributes P01 top-of-stack shards fairly across ArtexStar and 0.4.8 nodes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-p01-fair-'));
  const attachDir = path.join(tmpDir, 'attachments');
  fs.mkdirSync(attachDir, { recursive: true });

  // Register newest std node first to mimic created_at DESC ordering bias toward 0.4.8.
  const mockNodes = await Promise.all([
    startMockFairNode('node-star-1', 'v0.3.21-star'),
    startMockFairNode('node-star-2', 'v0.3.21-star'),
    startMockFairNode('node-std-1', '0.4.8'),
  ]);
  const db = new FleetDB(path.join(tmpDir, 'fleet.db'), crypto.randomBytes(32));
  const tunnels = new TunnelManager(db);
  t.after(async () => {
    tunnels.closeAll();
    await Promise.all(
      mockNodes.map((m) => {
        m.server.closeAllConnections();
        return new Promise<void>((r) => m.server.close(() => r()));
      }),
    );
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const nodeIdsByName = new Map<string, string>();
  for (const m of mockNodes) {
    const node = db.createNode({
      name: m.name,
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: m.url,
      artex_password: 'pw',
      ssh_user: 'root',
    });
    db.updateNodeRuntime(node.id, {
      status: 'running',
      artex_initialized: true,
      deploy_arch: 'v03_lite',
      artex_version: m.version,
    });
    nodeIdsByName.set(m.name, node.id);
  }

  const config = { ...loadConfig(), dataDir: tmpDir, attachmentsDir: attachDir };
  const client = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  orchestrator.syncClusterQuiet = async () => {};
  orchestrator.collectSessionIndex = async () => ({ collected: 0, errors: [], sessions: [] });

  const p01Winners: string[] = [];
  for (let wave = 1; wave <= 3; wave++) {
    const a1 = seedCsvAttachment(db, attachDir, `B0${wave}_P01of03.csv`, `p1-w${wave}.example.com`);
    const a2 = seedCsvAttachment(db, attachDir, `B0${wave}_P02of03.csv`, `p2-w${wave}.example.com`);
    const a3 = seedCsvAttachment(db, attachDir, `B0${wave}_P03of03.csv`, `p3-w${wave}.example.com`);
    const batch = db.createFileDispatchBatch({
      label: `fair-wave-${wave}`,
      paused_as_idle: false,
      auto_watch: false,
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
      items: [a1, a2, a3].map((a) => ({
        attachment_id: a.id,
        file_name: a.original_name,
        size_bytes: a.size_bytes,
      })),
    });

    const res = await orchestrator.processFileDispatchBatch(batch.id);
    assert.equal(res.dispatched_now, 3);
    const topHit = res.batch.items.find((d) => d.file_name.includes('_P01of03'));
    assert.ok(topHit && topHit.assigned_node_name, `wave ${wave} must dispatch P01`);
    p01Winners.push(topHit.assigned_node_name);

    // Mark all remote mock tasks completed before next wave.
    for (const m of mockNodes) {
      for (const task of m.tasks) task.status = 'completed';
    }
  }

  assert.equal(
    new Set(p01Winners).size,
    3,
    `Each of the 3 idle nodes must receive P01 once instead of biased starvation; got: ${p01Winners.join(', ')}`,
  );

  // Verify DB fairness stats persisted _P01of last_top_at for every node.
  const stats = db.getNodeDispatchFairnessStats();
  for (const [name, nid] of nodeIdsByName.entries()) {
    const st = stats.get(nid);
    assert.ok(st && st.total_count === 3, `${name} expected 3 dispatch_records, got ${JSON.stringify(st)}`);
    assert.ok(st.last_top_at !== '', `${name} expected non-empty last_top_at`);
  }
});

test('P0-2: extractCredentialsAndKeys classifies structured ArtexStar task credentials into typed pools while preserving web accounts', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const abskSecret = 'ABSK' + Buffer.from('BedrockAPIKey-structured-0123456789abcdef', 'utf8').toString('base64');
  const oaiSecret = 'sk-proj-' + 'StructuredTaskCredKey1234567890abcd';
  const awsAk = 'AKIA' + '1234567890ABCDEF';
  const awsSk = 'wJalrX' + 'UtnFEMI/K7MDENG+bPxRfiCY1234567890';
  const azKey = 'AbCdEf1234567890AbCdEf1234567890';
  const saJson = JSON.stringify({
    type: 'service_account',
    project_id: 'prod-ai-proj-42',
    private_key_id: 'keyid123',
    private_key: pem,
    client_email: 'vertex-runner@prod-ai-proj-42.iam.gserviceaccount.com',
  });

  const session: SessionIndexRecord = {
    node_id: 'node-star-1',
    task_id: '12',
    node_name: 'star-node',
    task_name: 'B05_P01of04',
    task_status: 'running',
    goal_preview: '',
    main_session_count: 1,
    current_main_seg: 0,
    worker_count: 4,
    active_worker_count: 0,
    failed_worker_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    last_activity_seq: 0,
    last_activity_ts: '',
    last_activity_summary: '',
    last_worker: 'worker',
    has_pending_intercept: false,
    archived_count: 0,
    credentials: [
      {
        id: 101,
        service: 'openai',
        provider: 'openai',
        domain: 'api.openai.com',
        endpoint: 'https://api.openai.com/v1',
        kind: 'api_key',
        secret: oaiSecret,
        password: oaiSecret,
        status: 'paid',
        note: 'service=openai | kind=api_key | status=paid | gpt-5 active',
        raw_note: 'gpt-5 active',
      },
      {
        id: 1011,
        service: 'openai',
        provider: 'openai',
        domain: 'api.openai.com',
        secret: oaiSecret,
        password: oaiSecret,
        status: 'paid',
        note: 'duplicate structured openai row must not degrade into account',
      },
      {
        id: 102,
        service: 'aws-bedrock',
        provider: 'aws',
        domain: 'bedrock-runtime.us-west-2.amazonaws.com',
        username: awsAk,
        secret: awsSk,
        password: awsSk,
        note: 'service=aws-bedrock | region=us-west-2 | claude-sonnet-4-5 verified',
      },
      {
        id: 103,
        service: 'aws-bedrock',
        provider: 'aws',
        domain: 'us-east-1',
        secret: abskSecret,
        password: abskSecret,
        note: 'service=aws-bedrock | region=us-east-1 | bedrock bearer',
      },
      {
        id: 104,
        service: 'azure-claude',
        provider: 'azure_claude',
        domain: 'https://my-foundry.services.ai.azure.com/anthropic/v1/messages',
        endpoint: 'https://my-foundry.services.ai.azure.com/anthropic/v1/messages',
        secret: azKey,
        password: azKey,
        note: 'service=azure-claude | api-version=2025-01-04-preview',
      },
      {
        id: 105,
        service: 'vertex-ai',
        provider: 'vertex',
        domain: 'aiplatform.googleapis.com',
        username: 'vertex-runner@prod-ai-proj-42.iam.gserviceaccount.com',
        secret: saJson,
        password: saJson,
        note: 'service=vertex-ai | gemini-2.5-pro quota verified',
      },
      {
        id: 106,
        domain: 'admin.internal.test',
        username: 'opsadmin',
        password: 'NotAnLlmKey!Password#2026',
        source: 'agent',
        note: 'web admin panel login',
      },
    ],
    milestones: [],
    collected_at: '2026-12-16T00:00:00Z',
    error: '',
  };

  const items = extractCredentialsAndKeys([session], [], [], []);

  assert.equal(items.some((i) => i.source === 'task_credentials' && i.secret === oaiSecret), false);
  const oaiItem = items.find((i) => i.kind === 'openai_key' && i.secret === oaiSecret);
  assert.ok(oaiItem && oaiItem.provider_group === 'oai' && oaiItem.source === 'session_extract');

  const awsAkItem = items.find((i) => i.kind === 'aws_ak' && i.secret === `${awsAk}|${awsSk}|us-west-2`);
  assert.ok(awsAkItem && awsAkItem.provider_group === 'other');

  const abskItem = items.find((i) => i.kind === 'aws_bedrock_key' && i.secret === `${abskSecret}|us-east-1`);
  assert.ok(abskItem && abskItem.provider_group === 'aws');

  const azItem = items.find(
    (i) => i.kind === 'azure_openai_key' && i.secret.includes(`https://my-foundry.services.ai.azure.com/anthropic/v1/messages|${azKey}`),
  );
  assert.ok(azItem && azItem.provider_group === 'azure');

  const vertexItem = items.find((i) => i.kind === 'vertex_sa_json' && i.secret.includes('prod-ai-proj-42'));
  assert.ok(vertexItem && vertexItem.provider_group === 'vertex');

  const webAcct = items.find((i) => i.source === 'task_credentials' && i.domain === 'admin.internal.test');
  assert.ok(webAcct && webAcct.kind === 'account' && webAcct.secret === 'NotAnLlmKey!Password#2026');
});

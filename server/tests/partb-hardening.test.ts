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
import { isSameCredentialSource } from '../phase3.js';
import { countFindingsFromReportMarkdown } from '../reports.js';
import { AutoSyncScheduler } from '../scheduler.js';
import type { NewApiChannelSummary } from '../sub2api.js';
import { TunnelManager } from '../tunnel.js';

function makeTempConfig(dir: string): FleetConfig {
  const attachmentsDir = path.join(dir, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });
  return {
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
}

test('countFindingsFromReportMarkdown parses headings/tables outside fences and upsertTaskReport clamps -1', () => {
  const mdHeadings = [
    '# Security Audit Report',
    '```markdown',
    '### 99. Fake heading inside code fence',
    '| 99 | high | ignored inside fence |',
    '```',
    '### 1. Exposed OpenAI Key',
    '### 2. AWS Bedrock Credentials',
    '#### [HIGH] Vertex SA Leak',
  ].join('\n');
  assert.equal(countFindingsFromReportMarkdown(mdHeadings), 3);

  const mdTable = [
    '| # | Severity | Title |',
    '|---|----------|-------|',
    '| 1 | critical | Azure OpenAI Key |',
    '| 2 | high | Anthropic Token |',
  ].join('\n');
  assert.equal(countFindingsFromReportMarkdown(mdTable), 2);
  assert.equal(countFindingsFromReportMarkdown('No findings at all.'), 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-partb-report-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const node = db.createNode({
      name: 'node-1',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      access_mode: 'direct',
    });
    db.upsertTaskReport({
      node_id: node.id,
      task_id: '10',
      node_name: 'node-1',
      task_name: 'Task 10',
      task_status: 'done',
      findings_count: -1,
      markdown: '# empty',
      fetched_at: new Date().toISOString(),
      error: '',
    });
    assert.equal(db.getTaskReport(node.id, '10')?.findings_count, 0);

    db.upsertTaskReport({
      node_id: node.id,
      task_id: '10',
      node_name: 'node-1',
      task_name: 'Task 10',
      task_status: 'done',
      findings_count: 5,
      markdown: mdHeadings,
      fetched_at: new Date().toISOString(),
      error: '',
    });
    assert.equal(db.getTaskReport(node.id, '10')?.findings_count, 5);

    db.upsertTaskReport({
      node_id: node.id,
      task_id: '10',
      node_name: 'node-1',
      task_name: 'Task 10',
      task_status: 'done',
      findings_count: -1,
      markdown: '',
      fetched_at: new Date().toISOString(),
      error: '',
    });
    assert.equal(db.getTaskReport(node.id, '10')?.findings_count, 5);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isSameCredentialSource disambiguates across nodes, task IDs, and recreated task names', () => {
  assert.equal(
    isSameCredentialSource(
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchA' },
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchB' },
    ),
    false,
  );
  assert.equal(
    isSameCredentialSource(
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchA' },
      { node_id: 'n2', task_id: '5', task_name: 'S5-BatchA' },
    ),
    false,
  );
  assert.equal(
    isSameCredentialSource(
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchA' },
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchA' },
    ),
    true,
  );
  assert.equal(
    isSameCredentialSource(
      { node_id: 'n1', task_id: '5', task_name: 'S5-BatchA' },
      { node_id: 'n1', task_id: '5' },
    ),
    true,
  );
});

test('checkNewApiChannelHealth alerts once per outage signature, posts webhook, and logs recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-partb-newapi-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const config = makeTempConfig(dir);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  const webhookPayloads: Array<Record<string, unknown>> = [];
  const webhookSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => webhookSrv.listen(0, '127.0.0.1', resolve));
  const webhookPort = (webhookSrv.address() as { port: number }).port;

  let currentChannels: NewApiChannelSummary[] = [
    { id: 1, name: 'fallback', type: 1, status: 1, priority: 0, models: 'deepseek-chat', group: 'default', tag: '' },
    { id: 18, name: 'ds-main', type: 1, status: 2, priority: 100, models: 'deepseek-chat', group: 'default', tag: '' },
  ];

  try {
    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: 'http://127.0.0.1:3000',
      admin_api_key: 'test-admin-key',
      user_id: '1',
      enabled: true,
    });
    db.saveFleetSettings({ notify_webhook_url: `http://127.0.0.1:${webhookPort}/hook` });

    const scheduler = new AutoSyncScheduler(db, orchestrator, {
      listNewApiChannels: async () => currentChannels,
    });

    const first = await scheduler.checkNewApiChannelHealth({ force: true, nowMs: 1_000_000 });
    assert.equal(first.alerted, true);
    assert.match(first.summary, /#18\(ds-main,st=2\)/);
    assert.match(first.summary, /priority<=0/);
    assert.equal(webhookPayloads.length, 1);
    assert.equal(webhookPayloads[0]?.event, 'new_api_channel_health');

    // Duplicate signature stays silent and throttles non-forced checks within 5 min
    const throttled = await scheduler.checkNewApiChannelHealth({ force: false, nowMs: 1_060_000 });
    assert.equal(throttled.summary, 'throttled');
    const repeated = await scheduler.checkNewApiChannelHealth({ force: true, nowMs: 1_400_000 });
    assert.equal(repeated.alerted, false);
    assert.equal(webhookPayloads.length, 1);

    // Recovery resets signature and writes info recovery log
    currentChannels = [
      { id: 1, name: 'fallback', type: 1, status: 1, priority: 0, models: 'deepseek-chat', group: 'default', tag: '' },
      { id: 18, name: 'ds-main', type: 1, status: 1, priority: 100, models: 'deepseek-chat', group: 'default', tag: '' },
    ];
    const recovered = await scheduler.checkNewApiChannelHealth({ force: true, nowMs: 1_800_000 });
    assert.equal(recovered.alerted, false);
    assert.equal(recovered.summary, 'healthy');

    const logs = db.listLogs({ category: 'system', limit: 20 }).events;
    assert.ok(logs.some((l) => l.level === 'warn' && l.title.includes('New API 主力渠道健康告警')));
    assert.ok(logs.some((l) => l.level === 'info' && l.title.includes('New API 高优渠道已恢复正常')));
  } finally {
    webhookSrv.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FleetOrchestrator staggers multi-node file batch dispatches when multiNodeDispatchStaggerMs > 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-partb-stagger-'));
  const config = makeTempConfig(dir);
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));

  const startTimes: number[] = [];
  const makeMockNode = async () => {
    let nextId = 1;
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
        if (u.pathname === '/api/tasks' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([]));
          return;
        }
        if (u.pathname === '/api/chat/upload') {
          if (u.searchParams.get('scope') === 'staging') {
            startTimes.push(Date.now());
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              attachments: [{ name: 'b.xlsx', path: 'uploads/b.xlsx', abs: '/app/data/drafts/staging/uploads/b.xlsx', size: 12 }],
            }),
          );
          return;
        }
        if (u.pathname === '/api/tasks' && req.method === 'POST') {
          nextId += 1;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: nextId, status: 'running' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    return { srv, port: (srv.address() as { port: number }).port };
  };

  const n1Srv = await makeMockNode();
  const n2Srv = await makeMockNode();
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  orchestrator.setMultiNodeDispatchStaggerMs(100);

  try {
    const n1 = db.createNode({
      name: 'stagger-1',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: n1Srv.port,
      artex_url: `http://127.0.0.1:${n1Srv.port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });
    const n2 = db.createNode({
      name: 'stagger-2',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: n2Srv.port,
      artex_url: `http://127.0.0.1:${n2Srv.port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });

    const p1 = path.join(config.attachmentsDir, 'b1.xlsx');
    const p2 = path.join(config.attachmentsDir, 'b2.xlsx');
    fs.writeFileSync(p1, 'scope1');
    fs.writeFileSync(p2, 'scope2');
    const a1 = db.addAttachment({
      id: crypto.randomUUID(),
      template_id: '',
      original_name: 'b1.xlsx',
      stored_path: p1,
      mime_type: 'application/octet-stream',
      size_bytes: 6,
      sha256: 'a1',
    });
    const a2 = db.addAttachment({
      id: crypto.randomUUID(),
      template_id: '',
      original_name: 'b2.xlsx',
      stored_path: p2,
      mime_type: 'application/octet-stream',
      size_bytes: 6,
      sha256: 'a2',
    });

    const batch = db.createFileDispatchBatch({
      label: 'stagger-batch',
      paused_as_idle: false,
      auto_watch: false,
      config: {
        name_template: 'T-{seq}-{file_stem}',
        category: 'AI',
        description_template: 'Audit {file_name}',
        goal_template: 'Verify credentials',
        intercept_rules: [],
        credentials: [],
        source_task_ids: [],
        llm_template_ids: [],
        auto_sync_missing_llm: false,
        scope_mode: 'auto',
        parse_scope_from_file: false,
        timeout_seconds: 1800,
        plan_heartbeat_seconds: 300,
        target_gate: false,
        target_gate_mode: 'off',
        seed_first_intent: false,
        llm_rotate: false,
        coverage_enabled: false,
        node_ids: [n1.id, n2.id],
        tag_filter: '',
      },
      items: [
        { attachment_id: a1.id, file_name: 'b1.xlsx', size_bytes: 6 },
        { attachment_id: a2.id, file_name: 'b2.xlsx', size_bytes: 6 },
      ],
    });

    const res = await orchestrator.processFileDispatchBatch(batch.id);
    assert.equal(res.dispatched_now, 2);
    assert.equal(startTimes.length, 2);
    const deltaMs = startTimes[1]! - startTimes[0]!;
    assert.ok(deltaMs >= 75, `expected staggered start >= 75ms, got ${deltaMs}ms`);
  } finally {
    n1Srv.srv.close();
    n2Srv.srv.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

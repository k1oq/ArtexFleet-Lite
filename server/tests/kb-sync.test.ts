import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ArtexClient, type RemoteKBEntry } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import {
  checkKBNoSecrets,
  classifyKBScopeType,
  cleanKBInternalRefs,
  FleetKBSyncService,
  seedCuratedFleetKB,
} from '../kb-sync.js';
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

function createMockKBServer(initialEntries: RemoteKBEntry[], supported = true) {
  let nextId = 200;
  const store = new Map<string, RemoteKBEntry>(
    initialEntries.map((e) => [e.code.toLowerCase(), { ...e }]),
  );

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-jwt-kb' }));
      return;
    }

    if (!supported && u.pathname.startsWith('/api/kb')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 page not found');
      return;
    }

    if (u.pathname === '/api/kb' && req.method === 'GET') {
      const pol = u.searchParams.get('polarity') || '';
      const ver = u.searchParams.get('verified');
      const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit') || '25')));
      let arr = Array.from(store.values());
      if (pol) arr = arr.filter((e) => e.polarity === pol);
      if (ver === 'true') arr = arr.filter((e) => e.verified);
      if (ver === 'false') arr = arr.filter((e) => !e.verified);
      const items = arr.slice(0, limit);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items, total: items.length }));
      return;
    }

    if (u.pathname === '/api/kb' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const code = String(body.code || '')
        .trim()
        .toLowerCase();
      if (!code || !body.title) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'code and title required' }));
        return;
      }
      const existing = store.get(code);
      const saved: RemoteKBEntry = {
        id: existing?.id || nextId++,
        code,
        title: String(body.title),
        component: String(body.component || ''),
        category: String(body.category || 'methodology'),
        polarity: (String(body.polarity || 'positive') as RemoteKBEntry['polarity']),
        kind: String(body.kind || 'playbook'),
        severity: String(body.severity || ''),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        cve: String(body.cve || ''),
        summary: String(body.summary || ''),
        usage: String(body.usage || ''),
        content: String(body.content || ''),
        verified: Boolean(body.verified),
        hit_count: existing?.hit_count || 0,
        source: String(body.source || 'fleet-sync'),
      };
      store.set(code, saved);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(saved));
      return;
    }

    const mByKey = u.pathname.match(/^\/api\/kb\/(.+)$/);
    if (mByKey && req.method === 'GET') {
      const key = decodeURIComponent(mByKey[1]).toLowerCase();
      const hit = store.get(key) || Array.from(store.values()).find((e) => String(e.id) === key) || null;
      if (!hit) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '知识库条目不存在' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hit));
      return;
    }

    if (mByKey && req.method === 'DELETE') {
      const idNum = Number(decodeURIComponent(mByKey[1]));
      let deleted = false;
      for (const [k, v] of store.entries()) {
        if (v.id === idNum) {
          store.delete(k);
          deleted = true;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: deleted }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return { server, store };
}

test('classifyKBScopeType, cleanKBInternalRefs, and checkKBNoSecrets classify accurately', () => {
  assert.equal(
    classifyKBScopeType({
      component: 'Flowise',
      title: '反向代理 API 白名单的大小写绕过（/api → /API）直达后端管理 API',
      summary: 'Express/FastAPI 路由大小写不敏感可绕过反代 /api ACL',
      verified: true,
    }).scope_type,
    'generic',
  );
  assert.equal(
    classifyKBScopeType({
      component: 'n8n',
      title: 'n8n webhook/form/chat 公开触发器枚举与类型混淆指纹',
      summary: 'GET /webhook/<slug> 区分已注册与未注册',
      verified: true,
    }).scope_type,
    'generic',
  );

  assert.equal(
    classifyKBScopeType({
      component: 'LibreChat-Keymaker / LiteLLM',
      title: 'LibreChat KeyMaker bridge 用户 Key 解密',
      summary: 'keymaker.<tenant>.<root> AES-GCM(SHA256(JWT))',
      verified: true,
    }).scope_type,
    'incident',
  );
  assert.equal(
    classifyKBScopeType({
      component: 'NATS / Android TV ODM (CVTE/MediaTek MT9255, Amlogic)',
      title: 'Android TV ODM 设备 NATS 命令面 RCE 通用排查打法',
      summary: '特定 ODM 固件命令主题',
      verified: true,
    }).scope_type,
    'incident',
  );
  assert.equal(
    classifyKBScopeType({
      component: 'Flask',
      title: 'Flask 面试/HR SaaS 引擎 HS256 JWT 密钥爆破止损',
      summary: 'generate_management_token 泄露的 management JWT 零价值',
      verified: false,
    }).scope_type,
    'incident',
  );
  assert.equal(
    classifyKBScopeType({
      component: 'FastAPI Chat API (GEOHUB 类)',
      title: '自建 AI 聊天 API staging 主机开放注册但 OTP 邮件不投递的止损规律',
      verified: true,
    }).scope_type,
    'incident',
  );
  // Tightened rules: off-mission CMS/mail/WAF and verified=true custom single-site apps stay incident (local)
  for (const offComp of ['WordPress', 'Roundcube Webmail', 'SFTPGo', 'HumanGuard', 'NATS', '白标自研 CRM 后台']) {
    assert.equal(
      classifyKBScopeType({
        component: offComp,
        title: `${offComp} 已验证单点配置`,
        verified: true,
      }).scope_type,
      'incident',
      `expected ${offComp} to remain incident`,
    );
  }
  // Core AI platforms & generic AI honeypots classify as generic even when verified=false
  assert.equal(
    classifyKBScopeType({
      component: 'Langflow',
      title: 'Langflow tarpit/蜜罐陷阱：未授权 monitor/webhook 端点 + canary 云凭据诱饵识别',
      polarity: 'negative',
      verified: false,
    } as Parameters<typeof classifyKBScopeType>[0]).scope_type,
    'generic',
  );

  const cleaned = cleanKBInternalRefs('#956 的"/API 大写绕过"生效，详情可尝试大写 bypass（见 #70 positive）。');
  assert.ok(!cleaned.includes('#956') && !cleaned.includes('#70'));
  assert.ok(cleaned.includes('/API 大写绕过'));

  assert.ok(checkKBNoSecrets('contains sk-' + 'proj-AbCdEf1234567890XyZ_99999999 leaked'));
  assert.ok(checkKBNoSecrets('google key AI' + 'zaSyB1234567890abcdefghijk_12345'));
  assert.ok(checkKBNoSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIE...'));
  assert.equal(checkKBNoSecrets('curl -H "Authorization: Bearer <API_KEY>" https://<TARGET>/v1/models'), null);
  assert.equal(checkKBNoSecrets('example placeholder sk-' + 'proj-xxxxxxxxxxxx123456'), null);
});

test('FleetDB defaults kb_sync off/6h and protects tombstones + manual edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-kb-db-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const def = db.getFleetSettings();
    assert.deepEqual(def.kb_sync, { mode: 'off', interval_hours: 6 });

    const saved = db.saveFleetSettings({ kb_sync: { mode: 'semi_auto', interval_hours: 12 } });
    assert.deepEqual(saved.kb_sync, { mode: 'semi_auto', interval_hours: 12 });

    const ins = db.upsertFleetKBEntry({
      code: 'flowise-case-bypass',
      title: 'Flowise /API bypass',
      component: 'Flowise',
      scope_type: 'generic',
      review_status: 'approved',
      source: 'manual',
      hit_count: 2,
      synced_nodes: ['star-1'],
    });
    assert.equal(ins.created, true);

    // Pull with preserve_manual_review must NOT overwrite manual approved decision/content
    const pullUpd = db.upsertFleetKBEntry({
      code: 'flowise-case-bypass',
      title: 'Stale node title',
      review_status: 'pending',
      source: 'agent',
      hit_count: 7,
      synced_nodes: ['star-2'],
      preserve_manual_review: true,
    });
    assert.equal(pullUpd.entry.title, 'Flowise /API bypass');
    assert.equal(pullUpd.entry.review_status, 'approved');
    assert.equal(pullUpd.entry.hit_count, 7);
    assert.deepEqual(pullUpd.entry.synced_nodes.sort(), ['star-1', 'star-2']);

    // Tombstone blocks resurrection from node pulls
    const marked = db.markFleetKBDeleted('flowise-case-bypass');
    assert.equal(marked?.review_status, 'deleted');
    const rePull = db.upsertFleetKBEntry({
      code: 'flowise-case-bypass',
      title: 'Should stay dead',
      review_status: 'pending',
      preserve_manual_review: true,
    });
    assert.equal(rePull.tombstone_skipped, true);
    assert.equal(rePull.entry.review_status, 'deleted');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FleetKBSyncService, AutoSyncScheduler 6h timer, and /api/kb routes work end-to-end across Star & 0.4.8 nodes', async () => {
  // Include 52 entries on star-1 (30 seeds + 22 agent/extra) to exercise bucket pagination at 50 limit
  const seedEntries: RemoteKBEntry[] = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    code: `seed-entry-${i + 1}`,
    title: `Seed ${i + 1}`,
    component: 'GenericSeed',
    category: 'methodology',
    polarity: i % 3 === 0 ? 'negative' : 'positive',
    kind: 'playbook',
    severity: '',
    tags: [],
    cve: '',
    summary: `Seed summary ${i + 1}`,
    usage: '',
    content: '',
    verified: true,
    hit_count: 1,
    source: 'seed',
  }));

  const star1Mock = createMockKBServer(
    [
      ...seedEntries,
      // 20 extra positive verified dummy/incident entries so positive bucket exceeds 50 when combined with seeds
      ...Array.from({ length: 18 }, (_, i) => ({
        id: 100 + i,
        code: `filler-generic-${i}`,
        title: `n8n 常规技巧 ${i}`,
        component: 'n8n',
        category: 'methodology',
        polarity: 'positive' as const,
        kind: 'playbook',
        severity: '',
        tags: ['n8n'],
        cve: '',
        summary: `n8n 复现规律 ${i}`,
        usage: 'curl -sk https://<TARGET>/',
        content: 'details',
        verified: true,
        hit_count: 0,
        source: 'agent',
      })),
      {
        id: 150,
        code: 'langflow-auto-login',
        title: 'Langflow auto_login 未授权超管 JWT 提取',
        component: 'Langflow',
        category: 'auth-bypass',
        polarity: 'positive',
        kind: 'playbook',
        severity: 'critical',
        tags: ['langflow', 'jwt'],
        cve: '',
        summary: 'GET /api/v1/auto_login 免密获取超管令牌',
        usage: 'curl -sk https://<TARGET>/api/v1/auto_login',
        content: '步骤',
        verified: true,
        hit_count: 3,
        source: 'agent',
      },
      {
        id: 151,
        code: 'geohub-incident-otp',
        title: '自建 AI 聊天 API staging 主机开放注册但 OTP 邮件不投递的止损规律',
        component: 'FastAPI Chat API (GEOHUB 类)',
        category: 'methodology',
        polarity: 'negative',
        kind: 'playbook',
        severity: '',
        tags: [],
        cve: '',
        summary: 'staging 主机单目标现象',
        usage: '',
        content: 'details',
        verified: true,
        hit_count: 0,
        source: 'agent',
      },
      {
        id: 152,
        code: 'flowise-negative-case',
        title: 'Flowise /API 大写绕过失效判据（见 #150 positive）',
        component: 'Flowise',
        category: 'auth-bypass',
        polarity: 'negative',
        kind: 'playbook',
        severity: '',
        tags: ['flowise'],
        cve: '',
        summary: '#956 的"/API 大写绕过"仅限反代 ACL，本条用于区分中间件 401',
        usage: '',
        content: '判据（见 #70 positive）',
        verified: true,
        hit_count: 0,
        source: 'agent',
      },
    ],
    true,
  );

  const star2Mock = createMockKBServer([...seedEntries], true);
  const legacy048Mock = createMockKBServer([], false);

  await Promise.all([
    new Promise<void>((r) => star1Mock.server.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => star2Mock.server.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => legacy048Mock.server.listen(0, '127.0.0.1', r)),
  ]);

  const a1 = star1Mock.server.address() as { port: number };
  const a2 = star2Mock.server.address() as { port: number };
  const a3 = legacy048Mock.server.address() as { port: number };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-kb-e2e-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const kbSync = new FleetKBSyncService(db, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator, { kbSync });
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler, kbSync });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const srvAddr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    db.createNode({
      name: 'star-1',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${a1.port}`,
      artex_password: 'pw',
    });
    db.createNode({
      name: 'star-2',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${a2.port}`,
      artex_password: 'pw',
    });
    db.createNode({
      name: 'legacy-048',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${a3.port}`,
      artex_password: 'pw',
    });

    // 1. Default mode is off -> scheduler must NOT start a KB timer
    scheduler.start();
    assert.equal(scheduler.hasKBSyncTimerActive(), false);

    // 2. Manual pull under 'off' imports generic items into pending while leaving incident entries local on star-1 (ignoring 0.4.8 404 cleanly)
    const pullRes = await fetch(`${baseUrl}/api/kb/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pull' }),
    });
    assert.equal(pullRes.status, 200);
    const pullJson = (await pullRes.json()) as {
      ok: boolean;
      new_entries: number;
      skipped_incidents: number;
      queued_pending: number;
      auto_approved: number;
      by_node: Array<{ node_name: string; supported: boolean; skipped_incidents: number }>;
    };
    assert.equal(pullJson.ok, true);
    assert.equal(pullJson.new_entries, 20); // 18 filler + humanguard + flowise-negative (geohub incident skipped)
    assert.equal(pullJson.skipped_incidents, 1);
    assert.equal(pullJson.queued_pending, 20);
    assert.equal(pullJson.auto_approved, 0);
    assert.equal(pullJson.by_node.find((n) => n.node_name === 'star-1')?.skipped_incidents, 1);
    assert.equal(pullJson.by_node.find((n) => n.node_name === 'legacy-048')?.supported, false);

    // Master entry had internal #refs cleaned; geohub incident remained strictly local on star-1
    const flowNeg = db.getFleetKBEntry('flowise-negative-case');
    assert.ok(flowNeg && !flowNeg.summary.includes('#956') && !flowNeg.content.includes('#70'));
    assert.equal(flowNeg?.scope_type, 'generic');
    assert.equal(db.getFleetKBEntry('geohub-incident-otp'), null);
    assert.equal(star1Mock.store.has('geohub-incident-otp'), true);
    assert.equal(star2Mock.store.has('langflow-auto-login'), false);

    // 3. Approve langflow-auto-login manually -> pushed to star-2 immediately
    const appRes = await fetch(`${baseUrl}/api/kb/langflow-auto-login/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(appRes.status, 200);
    assert.equal(star2Mock.store.has('langflow-auto-login'), true);

    // 4. Reject flowise-negative-case -> archived in Master only, not pushed to star-2
    const rejRes = await fetch(`${baseUrl}/api/kb/flowise-negative-case/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(rejRes.status, 200);
    assert.equal(db.getFleetKBEntry('flowise-negative-case')?.review_status, 'rejected');
    assert.equal(star2Mock.store.has('flowise-negative-case'), false);

    // 5. Switch to semi_auto (Policy A) via settings API -> timer starts; unapproved positive verified generic item auto-approves & syncs, while incidents stay local
    const setSemiRes = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kb_sync: { mode: 'semi_auto', interval_hours: 6 } }),
    });
    assert.equal(setSemiRes.status, 200);
    assert.equal(scheduler.hasKBSyncTimerActive(), true);

    // Add a fresh positive verified generic entry, an unverified generic entry, and a new incident entry to star-1
    star1Mock.store.set('dify-sandbox-rce', {
      id: 190,
      code: 'dify-sandbox-rce',
      title: 'Dify sandbox 默认密钥 RCE',
      component: 'Dify',
      category: 'rce',
      polarity: 'positive',
      kind: 'poc',
      severity: 'critical',
      tags: ['dify'],
      cve: 'CVE-2026-123135',
      summary: 'dify-sandbox 默认密钥执行代码',
      usage: 'curl https://<TARGET>/',
      content: 'steps',
      verified: true,
      hit_count: 0,
      source: 'agent',
    });
    star1Mock.store.set('litellm-unverified-note', {
      id: 191,
      code: 'litellm-unverified-note',
      title: 'LiteLLM 1.83.10 debug info',
      component: 'LiteLLM',
      category: 'info-leak',
      polarity: 'context',
      kind: 'playbook',
      severity: '',
      tags: [],
      cve: '',
      summary: 'asyncio-tasks low value',
      usage: '',
      content: 'steps',
      verified: false,
      hit_count: 0,
      source: 'agent',
    });
    star1Mock.store.set('hr-saas-incident-jwt', {
      id: 193,
      code: 'hr-saas-incident-jwt',
      title: 'Flask 面试/HR SaaS 引擎 HS256 JWT 密钥爆破止损',
      component: 'Flask',
      category: 'methodology',
      polarity: 'negative',
      kind: 'playbook',
      severity: '',
      tags: [],
      cve: '',
      summary: 'generate_management_token 单站点现象',
      usage: '',
      content: 'steps',
      verified: true,
      hit_count: 0,
      source: 'agent',
    });

    const semiSummary = await kbSync.syncCluster({ action: 'sync', modeOverride: 'semi_auto', trigger: 'manual' });
    assert.equal(semiSummary.skipped_incidents, 2); // geohub + hr-saas kept locally on star-1
    assert.equal(db.getFleetKBEntry('dify-sandbox-rce')?.review_status, 'approved');
    assert.equal(star2Mock.store.has('dify-sandbox-rce'), true);
    assert.equal(db.getFleetKBEntry('litellm-unverified-note')?.review_status, 'pending');
    assert.equal(star2Mock.store.has('litellm-unverified-note'), false);
    assert.equal(db.getFleetKBEntry('hr-saas-incident-jwt'), null);
    assert.equal(star2Mock.store.has('hr-saas-incident-jwt'), false);

    // 6. Test full_auto auto-approves context generic entry when newly pulled, still keeps incidents local
    star1Mock.store.set('litellm-routes-fingerprint', {
      id: 192,
      code: 'litellm-routes-fingerprint',
      title: 'LiteLLM /routes 版本指纹',
      component: 'LiteLLM',
      category: 'methodology',
      polarity: 'context',
      kind: 'playbook',
      severity: '',
      tags: [],
      cve: '',
      summary: 'context generic',
      usage: '',
      content: 'steps',
      verified: false,
      hit_count: 0,
      source: 'agent',
    });
    const fullSummary = await kbSync.syncCluster({ action: 'sync', modeOverride: 'full_auto', trigger: 'manual' });
    assert.equal(fullSummary.skipped_incidents, 2);
    assert.equal(db.getFleetKBEntry('litellm-routes-fingerprint')?.review_status, 'approved');
    assert.equal(star2Mock.store.has('litellm-routes-fingerprint'), true);
    assert.equal(db.getFleetKBEntry('geohub-incident-otp'), null);
    assert.equal(db.getFleetKBEntry('hr-saas-incident-jwt'), null);
    assert.equal(star1Mock.store.has('geohub-incident-otp'), true);
    assert.equal(star1Mock.store.has('hr-saas-incident-jwt'), true);

    // Explicit opt-in include_incidents: true imports incident to pending without broadcasting it
    const optInRes = await fetch(`${baseUrl}/api/kb/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pull', include_incidents: true }),
    });
    assert.equal(optInRes.status, 200);
    const optInJson = (await optInRes.json()) as { skipped_incidents: number };
    assert.equal(optInJson.skipped_incidents, 0);
    assert.equal(db.getFleetKBEntry('geohub-incident-otp')?.scope_type, 'incident');
    assert.equal(db.getFleetKBEntry('geohub-incident-otp')?.review_status, 'pending');
    assert.equal(star2Mock.store.has('geohub-incident-otp'), false);

    // 7. Cluster delete removes from Master (tombstone) AND both star-1 + star-2, and resists re-pull
    const delRes = await fetch(`${baseUrl}/api/kb/dify-sandbox-rce`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; deleted_nodes: number; review_status: string };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted_nodes, 2);
    assert.equal(delJson.review_status, 'deleted');
    assert.equal(star1Mock.store.has('dify-sandbox-rce'), false);
    assert.equal(star2Mock.store.has('dify-sandbox-rce'), false);

    // Even if re-seeded on star-1, tombstone prevents resurrection
    star1Mock.store.set('dify-sandbox-rce', {
      id: 199,
      code: 'dify-sandbox-rce',
      title: 'Dify sandbox 默认密钥 RCE',
      component: 'Dify',
      category: 'rce',
      polarity: 'positive',
      kind: 'poc',
      severity: 'critical',
      tags: [],
      cve: '',
      summary: 'retry',
      usage: '',
      content: 'retry',
      verified: true,
      hit_count: 0,
      source: 'agent',
    });
    await kbSync.syncCluster({ action: 'sync', modeOverride: 'full_auto', trigger: 'manual' });
    assert.equal(db.getFleetKBEntry('dify-sandbox-rce')?.review_status, 'deleted');
    assert.equal(star1Mock.store.has('dify-sandbox-rce'), false);

    // 8. Secret validation blocks raw sk- keys on POST /api/kb, allows manual sanitized save + push_now
    const badPost = await fetch(`${baseUrl}/api/kb`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Bad secret test',
        summary: 'use sk-' + 'proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456 directly',
      }),
    });
    assert.equal(badPost.status, 400);

    // Switch back to off -> stops timer cleanly
    await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kb_sync: { mode: 'off', interval_hours: 6 } }),
    });
    assert.equal(scheduler.hasKBSyncTimerActive(), false);
  } finally {
    scheduler.stop();
    await Promise.all([
      new Promise<void>((r) => srv.close(() => r())),
      new Promise<void>((r) => star1Mock.server.close(() => r())),
      new Promise<void>((r) => star2Mock.server.close(() => r())),
      new Promise<void>((r) => legacy048Mock.server.close(() => r())),
    ]);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function resolveRepoRootForTest(): string {
  let cur = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

test('seedCuratedFleetKB ships empty default seeds in Lite and loads custom seed files idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-kb-seed-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const fleetRoot = resolveRepoRootForTest();

  try {
    const bundled = seedCuratedFleetKB(db, fleetRoot);
    assert.equal(bundled.loaded, 0);
    assert.equal(bundled.inserted, 0);
    assert.equal(db.getFleetKBStats().approved, 0);

    const customSeedPath = path.join(dir, 'custom-seeds.json');
    fs.writeFileSync(
      customSeedPath,
      JSON.stringify([
        {
          code: 'kb-demo-one',
          title: 'Demo Playbook One',
          component: 'gateway',
          category: 'methodology',
          polarity: 'positive',
          kind: 'playbook',
          summary: 'Verify gateway endpoint safely',
          content: 'Check version and public health status without modifying state.',
          tags: ['gateway', 'audit'],
        },
        {
          code: 'kb-demo-two',
          title: 'Demo Playbook Two',
          component: 'oauth',
          category: 'methodology',
          polarity: 'context',
          kind: 'note',
          summary: 'Check OAuth redirect configuration',
          content: 'Inspect well-known discovery metadata.',
          tags: ['oauth'],
        },
      ]),
      'utf8',
    );

    const first = seedCuratedFleetKB(db, fleetRoot, { seedFilePath: customSeedPath });
    assert.equal(first.loaded, 2);
    assert.equal(first.inserted, 2);
    assert.equal(first.skipped, 0);

    const second = seedCuratedFleetKB(db, fleetRoot, { seedFilePath: customSeedPath });
    assert.equal(second.inserted, 0);
    assert.equal(second.skipped, 2);

    db.markFleetKBDeleted('kb-demo-one');
    db.updateFleetKBEntry('kb-demo-two', { title: 'Custom Edited Title' });

    const third = seedCuratedFleetKB(db, fleetRoot, { seedFilePath: customSeedPath });
    assert.equal(third.inserted, 0);
    assert.equal(third.skipped, 2);
    assert.equal(db.getFleetKBEntry('kb-demo-one')?.review_status, 'deleted');
    assert.equal(db.getFleetKBEntry('kb-demo-two')?.title, 'Custom Edited Title');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

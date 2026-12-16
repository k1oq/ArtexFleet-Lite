import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { FleetDB } from '../db.js';
import { EgressProxyBridge } from '../egress-proxy-bridge.js';
import { computeCredentialTagKey } from '../phase3.js';
import { ProbeEgressRouter, type SSHConnectionLike } from '../probe-egress-router.js';
import type { AggregatedCredentialItem } from '../types.js';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-probe-bridge-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  return { dir, masterKey, db };
}

function makeCred(overrides: Partial<AggregatedCredentialItem> = {}): AggregatedCredentialItem {
  return {
    id: overrides.id || 'cred-1',
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: 'OpenAI Key',
    domain: 'demo.example',
    username: '',
    secret: 'sk-proj-' + 'RealKey9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3zA5bC7dE',
    note: '',
    sources: [],
    ...overrides,
  };
}

test('Master routes probes through standalone probe-service with private EgressProxyBridge (auth-enforced) and falls back cleanly when service is down', async () => {
  const { dir, db } = createTempDb();

  // 1. Local target server representing an upstream LLM API
  const targetServer = http.createServer((req, res) => {
    if (req.url?.endsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '1' } }] }));
  });
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
  const targetAddr = targetServer.address();
  assert.ok(targetAddr && typeof targetAddr !== 'string');

  // 2. Fake child node SSH connection whose forwardOut opens a TCP socket to our local targetServer
  let forwardOutCalls = 0;
  const fakeSshConn: SSHConnectionLike = {
    isClosed: () => false,
    close: () => undefined,
    onClose: () => () => undefined,
    forwardOut: async (_srcIp, _srcPort, _dstIp, dstPort) => {
      forwardOutCalls += 1;
      return await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: dstPort }, () => resolve(sock));
        sock.once('error', reject);
      });
    },
  };

  // Seed 1 running child node in FleetDB so ProbeEgressRouter routes through it
  const childNode = db.createNode({
    name: 'child-egress-1',
    host: '203.0.113.10',
    ssh_port: 22,
    ssh_user: 'root',
    auth_type: 'password',
    ssh_password: 'pw',
    artex_password: 'pw',
  });
  db.updateNodeRuntime(childNode.id, { status: 'running' });
  db.setCredentialProbeSkipProviders([]);
  db.setCredentialProbeDistributedEgress(true);

  const egressRouter = new ProbeEgressRouter(db, null, {
    connectFn: async () => fakeSshConn,
  });
  const bridge = new EgressProxyBridge(egressRouter);

  // 3. Mock standalone probe-service accepting /v1/probe/batch and verifying private proxy_url forwarding
  const receivedBatchBodies: Array<Record<string, unknown>> = [];
  const mockProbeService = http.createServer(async (req, res) => {
    if (req.url === '/v1/probe/batch' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        proxy_url?: string;
        target_models?: Record<string, string[]>;
        items?: Array<{ id?: string; secret?: string }>;
      };
      receivedBatchBodies.push(body as Record<string, unknown>);

      // Actually exercise Master's private EgressProxyBridge over CONNECT to prove child-node SSH forwardOut works!
      if (body.proxy_url) {
        const pUrl = new URL(body.proxy_url);
        const auth = `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`;
        const connectStatus = await new Promise<number>((resolve, reject) => {
          const cReq = http.request({
            host: pUrl.hostname,
            port: Number(pUrl.port),
            method: 'CONNECT',
            path: `127.0.0.1:${targetAddr.port}`,
            headers: {
              Host: `127.0.0.1:${targetAddr.port}`,
              'Proxy-Authorization': auth,
              'X-Egress-Affinity': 'origin:api.openai.com',
            },
          });
          cReq.once('connect', (cRes, sock) => {
            sock.destroy();
            resolve(cRes.statusCode ?? 0);
          });
          cReq.once('error', reject);
          cReq.end();
        });
        assert.equal(connectStatus, 200);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          results: (body.items || []).map((it, idx) => ({
            index: idx,
            id: it.id || `p-${idx}`,
            probed: true,
            tier: 'paid',
            sub_provider: 'OpenAI',
            base_url: '',
            summary: '实测付费可用·顶级gpt-6.3-astra/12模型',
            probe_mode: 'deep',
            http_status: 200,
            models_sample: ['gpt-6.3-astra', 'gpt-6-luna'],
            rate_limit_tpm: 30_000_000,
          })),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((r) => mockProbeService.listen(0, '127.0.0.1', r));
  const svcAddr = mockProbeService.address();
  assert.ok(svcAddr && typeof svcAddr !== 'string');

  try {
    // Verify bridge rejects unauthenticated CONNECT with 407!
    const bridgeUrl = await bridge.ensureStarted();
    const bParsed = new URL(bridgeUrl);
    const bAuth = `Basic ${Buffer.from('fleet:' + bParsed.password, 'utf8').toString('base64')}`;
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const cReq = http.request({
        host: bParsed.hostname,
        port: Number(bParsed.port),
        method: 'CONNECT',
        path: `127.0.0.1:${targetAddr.port}`,
      });
      cReq.once('connect', (cRes, sock) => {
        sock.destroy();
        resolve(cRes.statusCode ?? 0);
      });
      cReq.once('error', reject);
      cReq.end();
    });
    assert.equal(unauthStatus, 407);

    // 1. Happy path: Master sends batch to remote probe-service + passes private bridge proxy_url
    const mgr = new CredentialClassifierManager(db, undefined, undefined, {
      egressRouter,
      egressProxyBridge: bridge,
      probeServiceUrl: `http://127.0.0.1:${svcAddr.port}`,
      sameOriginJitterRangeMs: [0, 0],
    });
    const item1 = makeCred();
    const stats = await mgr.classifyCredentials([item1], { force: true, mode: 'probe_only' });
    assert.equal(stats.probed, 1);
    assert.equal(mgr.getStatus(0).probe_service_configured, true);
    assert.equal(mgr.getStatus(0).probe_engine, 'remote_service');
    assert.equal(receivedBatchBodies.length, 1);
    assert.ok(String(receivedBatchBodies[0].proxy_url || '').startsWith('http://fleet:'));
    assert.deepEqual(
      (receivedBatchBodies[0].target_models as Record<string, string[]>).openai,
      ['gpt-6.3-astra'],
    );
    assert.equal(forwardOutCalls, 1);
    assert.equal(egressRouter.routedRequests, 1);

    const saved = db.getCredentialAiTagsMap().get(computeCredentialTagKey(item1));
    assert.equal(saved?.tier, 'paid');
    assert.match(saved?.summary || '', /顶级gpt-6\.3-astra/);
    assert.equal(saved?.rate_limit_tpm, 30_000_000);

    // Verify bridge forwards X-Proxy-Error-Code: ENOTFOUND on CONNECT to non-existent host!
    const deadConnectRes = await new Promise<{ statusCode: number; errorCodeHeader: string }>((resolve, reject) => {
      const cReq = http.request({
        host: bParsed.hostname,
        port: Number(bParsed.port),
        method: 'CONNECT',
        path: 'nonexistent-az-bridge-check-9999.invalid:443',
        headers: { 'Proxy-Authorization': bAuth },
      });
      cReq.once('connect', (cRes, sock) => {
        sock.destroy();
        resolve({
          statusCode: cRes.statusCode ?? 0,
          errorCodeHeader: String(cRes.headers['x-proxy-error-code'] || ''),
        });
      });
      cReq.once('error', reject);
      cReq.end();
    });
    assert.equal(deadConnectRes.statusCode, 502);
    assert.equal(deadConnectRes.errorCodeHeader, 'ENOTFOUND');

    // 2. Fallback path: remote probe-service unreachable -> logs warn & marks remote_fallback without crashing
    const deadPort = 1;
    const mgrFallback = new CredentialClassifierManager(db, undefined, undefined, {
      egressRouter: null,
      egressProxyBridge: null,
      probeServiceUrl: `http://127.0.0.1:${deadPort}`,
      sameOriginJitterRangeMs: [0, 0],
    });
    // Use an .invalid custom relay so built-in fallback hits fast ENOTFOUND after remote service fails
    const item2 = makeCred({
      id: 'cred-fallback',
      kind: 'relay_api_key',
      provider_group: 'relay',
      secret: 'relay|https://probe-fallback.invalid/v1|sk-FallbackKey9aB2cD4eF6gH8jK0mN3pQ5',
    });
    await mgrFallback.classifyCredentials([item2], { force: true, mode: 'probe_only' });
    assert.equal(mgrFallback.getStatus(0).probe_engine, 'remote_fallback');
    const savedFallback = db.getCredentialAiTagsMap().get(computeCredentialTagKey(item2));
    assert.equal(savedFallback?.tier, 'invalid');
    assert.match(savedFallback?.summary || '', /DNS无效/);
    const warnLogs = db
      .listLogs({ level: 'warn', category: 'system', limit: 10 })
      .events.filter((e) => e.title.includes('独立测活微服务不可达'));
    assert.equal(warnLogs.length, 1);
  } finally {
    bridge.close();
    egressRouter.closeAll();
    db.close();
    await new Promise<void>((r) => mockProbeService.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

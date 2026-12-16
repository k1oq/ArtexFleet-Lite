import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FleetDB } from '../db.js';
import { sendProbeHttpRequest } from '../credential-prober.js';
import { ProbeEgressRouter, type SSHConnectionLike } from '../probe-egress-router.js';
import type { TunnelManager } from '../tunnel.js';

function createTempDb(): { db: FleetDB; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-egress-test-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  return { db, dir };
}

test('ProbeEgressRouter routes HTTP through SSH forwardOut channels, hashes affinity, reuses tunnels, and handles cooldowns', async () => {
  const observedHeaders: Array<{ ua: string; path: string }> = [];
  const server = http.createServer((req, res) => {
    observedHeaders.push({
      ua: String(req.headers['user-agent'] || ''),
      path: String(req.url || ''),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ip: '203.0.113.77' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;

  const { db, dir } = createTempDb();
  try {
    const n1 = db.createNode({ name: 'child-1', host: '203.0.113.11', ssh_port: 22, ssh_user: 'root', auth_type: 'password', ssh_password: 'pw1', artex_password: 'a1' });
    const n2 = db.createNode({ name: 'child-2', host: '203.0.113.22', ssh_port: 22, ssh_user: 'root', auth_type: 'password', ssh_password: 'pw2', artex_password: 'a2' });
    const n3 = db.createNode({ name: 'child-stopped', host: '203.0.113.33', ssh_port: 22, ssh_user: 'root', auth_type: 'password', ssh_password: 'pw3', artex_password: 'a3' });
    db.updateNodeRuntime(n1.id, { status: 'running' });
    db.updateNodeRuntime(n2.id, { status: 'running' });
    db.updateNodeRuntime(n3.id, { status: 'stopped' });

    const connectCounts = new Map<string, number>();
    const closedNodeIds: string[] = [];
    const forwardCalls: string[] = [];
    let simulateProhibitOnN1 = false;
    let simulateTargetFailOnAll = false;

    const mkFakeConn = (nodeId: string): SSHConnectionLike => {
      let closed = false;
      const closeCbs = new Set<() => void>();
      return {
        isClosed: () => closed,
        close: () => {
          closed = true;
          closedNodeIds.push(nodeId);
          for (const cb of closeCbs) cb();
        },
        onClose: (cb) => {
          closeCbs.add(cb);
          return () => closeCbs.delete(cb);
        },
        forwardOut: async (_srcIp, _srcPort, _dstIp, _dstPort) => {
          forwardCalls.push(nodeId);
          if (simulateProhibitOnN1 && nodeId === n1.id) {
            throw new Error('(SSH) Channel open failure: Administratively prohibited');
          }
          if (simulateTargetFailOnAll) {
            throw new Error('(SSH) Channel open failure: open failed');
          }
          return await new Promise<net.Socket>((resolve, reject) => {
            const s = net.connect(port, '127.0.0.1');
            s.once('connect', () => resolve(s));
            s.once('error', reject);
          });
        },
      };
    };

    const borrowedTunnelConn = mkFakeConn(n2.id);
    const fakeTunnels = {
      getActiveConnection: (id: string) => (id === n2.id ? (borrowedTunnelConn as never) : null),
    } as unknown as TunnelManager;

    let directFallbackCalls = 0;
    const router = new ProbeEgressRouter(db, fakeTunnels, {
      connectFn: async (node) => {
        connectCounts.set(node.id, (connectCounts.get(node.id) || 0) + 1);
        return mkFakeConn(node.id);
      },
      directHttpRequest: async () => {
        directFallbackCalls += 1;
        return { status: 200, body: JSON.stringify({ fallback: true }), headers: {} };
      },
    });

    try {
      // 1. Only running nodes with secrets are eligible
      const eligible = router.listEligibleNodes();
      assert.deepEqual(
        eligible.map((n) => n.id).sort(),
        [n1.id, n2.id].sort(),
      );
      assert.equal(router.getAvailableNodeCount(), 2);

      // 2. Affinity picks same node consistently and distributes distinct keys across both nodes
      const picked1a = router.pickNodeForAffinity('gcp-project:same-a');
      const picked1b = router.pickNodeForAffinity('gcp-project:same-a');
      assert.equal(picked1a?.id, picked1b?.id);
      const seenPicked = new Set<string>();
      for (let i = 0; i < 20; i++) {
        const p = router.pickNodeForAffinity(`affinity-key-${i}`);
        if (p) seenPicked.add(p.id);
      }
      assert.equal(seenPicked.size, 2);

      // 3. Reuses active TunnelManager connection on n2 without calling connectFn
      const tunnelGot = await router.getOrConnect(eligible.find((n) => n.id === n2.id)!);
      assert.equal(tunnelGot.borrowed, true);
      assert.equal(connectCounts.get(n2.id) || 0, 0);

      // 4. Full HTTP request routed over forwardOut + stealth User-Agent verified
      let keyForN1 = 'force-n1';
      for (let i = 0; i < 30; i++) {
        if (router.pickNodeForAffinity(`k-${i}`)?.id === n1.id) {
          keyForN1 = `k-${i}`;
          break;
        }
      }
      const reqN1 = router.createHttpRequestForKey(keyForN1, { allowDirectFallback: true });
      const res1 = await reqN1({ url: `http://api.openai.com:${port}/v1/models`, method: 'GET' });
      assert.equal(res1.status, 200);
      assert.ok(observedHeaders.length >= 1);
      assert.equal(observedHeaders[0].ua, 'OpenAI/JS 4.96.0');
      assert.equal(router.routedRequests, 1);
      assert.equal(router.fallbackRequests, 0);
      assert.equal(forwardCalls[forwardCalls.length - 1], n1.id);

      // Second call on n1 reuses pooled SSH connection (connectCount stays 1)
      await reqN1({ url: `http://api.openai.com:${port}/v1/chat`, method: 'GET' });
      assert.equal(connectCounts.get(n1.id), 1);

      // 5. sendProbeHttpRequest direct stealth UA verification
      const directStealth = await sendProbeHttpRequest({ url: `http://generativelanguage.googleapis.com:${port}/test`, method: 'GET' }, () =>
        net.connect(port, '127.0.0.1'),
      );
      assert.equal(directStealth.status, 200);
      assert.equal(observedHeaders[observedHeaders.length - 1].ua, 'google-genai-sdk/1.15.0 gl-node/22.14.0');

      // 6. 'Administratively prohibited' cools down n1 and fails over cleanly to n2
      simulateProhibitOnN1 = true;
      const resFailover = await reqN1({ url: `http://api.openai.com:${port}/failover`, method: 'GET' });
      assert.equal(resFailover.status, 200);
      assert.equal(router.getAvailableNodeCount(), 1);
      assert.equal(router.fallbackRequests, 0);
      assert.equal(forwardCalls[forwardCalls.length - 1], n2.id);

      // 7. Target-side 'open failed' does NOT cool down healthy n2 and delegates to directHttpRequest fallback
      simulateTargetFailOnAll = true;
      const reqN2 = router.createHttpRequestForKey('any-after-n1-cooldown', { allowDirectFallback: true });
      const resTargetFail = await reqN2({ url: `http://dead-target.openai.azure.com:${port}/models`, method: 'GET' });
      assert.equal(resTargetFail.status, 200);
      assert.match(resTargetFail.body, /"fallback":true/);
      assert.equal(router.getAvailableNodeCount(), 1, 'healthy n2 must stay out of cooldown on target-side open failed');
      assert.equal(directFallbackCalls, 1);
      assert.equal(router.fallbackRequests, 1);

      // 8. closeAll() closes pooled n1 but never closes borrowed tunnel connection on n2
      router.closeAll();
      assert.equal(borrowedTunnelConn.isClosed(), false);
    } finally {
      router.closeAll();
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

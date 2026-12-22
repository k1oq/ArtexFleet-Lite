import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { sendProbeHttpRequest } from '../credential-prober.js';
import { FleetDB } from '../db.js';
import { computeCredentialTagKey } from '../phase3.js';
import type { AggregatedCredentialItem } from '../types.js';

function makeCred(secret: string, domain: string): AggregatedCredentialItem {
  return {
    id: computeCredentialTagKey({ secret, domain }),
    source: 'session_extract',
    kind: 'relay_api_key',
    provider_group: 'sk',
    label: `Relay Key ${secret.slice(-4)}`,
    domain,
    username: '',
    secret,
    note: '',
    context_snippet: '',
    sources: [{ node_id: 'n1', node_name: '198.51.100.139', task_id: '1' }],
  };
}

test('sendProbeHttpRequest settles promptly when remote TCP drops mid-chunked body after 200 headers', async () => {
  const srv = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n5\r\nhello\r\n');
      setTimeout(() => {
        socket.destroy();
      }, 25);
    });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        sendProbeHttpRequest({
          url: `http://127.0.0.1:${addr.port}/v1/models`,
          method: 'GET',
          timeoutMs: 4_000,
        }),
      /aborted|closed|reset|ECONNRESET|socket hang up/i,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_500, `expected immediate rejection on mid-body TCP drop, took ${elapsed}ms`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('sendProbeHttpRequest enforces wall-clock hard timeout on slow-drip SSE streams', async () => {
  const timers: NodeJS.Timeout[] = [];
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: start\n\n');
    const iv = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write('data: ping\n\n');
      } else {
        clearInterval(iv);
      }
    }, 45);
    timers.push(iv);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        sendProbeHttpRequest({
          url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
          method: 'POST',
          body: '{"model":"x","messages":[{"role":"user","content":"hi"}]}',
          timeoutMs: 220,
        }),
      /probe timeout/i,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_500, `expected hard wall-clock timeout on slow SSE stream, took ${elapsed}ms`);
  } finally {
    for (const iv of timers) clearInterval(iv);
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('sendProbeHttpRequest stops draining infinite oversized streams once MAX_PROBE_BODY_BYTES is reached', async () => {
  const chunk = Buffer.alloc(32 * 1024, 'A');
  const timers: NodeJS.Timeout[] = [];
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    let sent = 0;
    const iv = setInterval(() => {
      if (res.destroyed || res.writableEnded || sent > 16) {
        clearInterval(iv);
        return;
      }
      sent += 1;
      res.write(chunk);
    }, 10);
    timers.push(iv);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const t0 = Date.now();
    const res = await sendProbeHttpRequest({
      url: `http://127.0.0.1:${addr.port}/huge`,
      method: 'GET',
      timeoutMs: 5_000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(Buffer.byteLength(res.body, 'utf8'), 256 * 1024);
    assert.ok(elapsed < 1_500, `expected early cap resolve, took ${elapsed}ms`);
  } finally {
    for (const iv of timers) clearInterval(iv);
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('sendProbeHttpRequest enforces wall-clock timeout even when customCreateConnection socket has no-op setTimeout (SSH shim)', async () => {
  const sockets: net.Socket[] = [];
  const srv = net.createServer((sock) => {
    sockets.push(sock);
    // Accept TCP and remain completely silent forever
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');

  const clientHolder: { sock: net.Socket | null } = { sock: null };
  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        sendProbeHttpRequest(
          {
            url: `http://127.0.0.1:${addr.port}/silent`,
            method: 'GET',
            timeoutMs: 220,
          },
          () => {
            const s = net.connect(addr.port, '127.0.0.1');
            // Simulate ProbeEgressRouter.ensureSocketShim where setTimeout is a no-op on ssh2 Duplex channels
            (s as unknown as Record<string, unknown>).setTimeout = () => s;
            clientHolder.sock = s;
            return s;
          },
        ),
      /probe timeout/i,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_500, `expected wall-clock timeout despite no-op setTimeout, took ${elapsed}ms`);
    assert.equal(clientHolder.sock?.destroyed, true, 'underlying shimmed socket must be destroyed on timeout');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('CredentialClassifierManager per-item timeout prevents deadlocking originChains, probeWorkers, running flag, and subsequent runs', async () => {
  const db = new FleetDB(':memory:', randomBytes(32));
  const hungOrigin = 'https://hung-relay-node1.acme-cloud.io/v1';
  const items: AggregatedCredentialItem[] = [
    makeCred(`relay|${hungOrigin}|sk-hung-a1B2c3D4e5F6g7H8i9J0k1L2m3N4`, 'hung-relay-node1.acme-cloud.io'),
    makeCred(`relay|${hungOrigin}|sk-live-z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6`, 'hung-relay-node1.acme-cloud.io'),
    makeCred('relay|https://hung-node2.acme-cloud.io/v1|sk-hung-b2C3d4E5f6G7h8I9j0K1l2M3n4O5', 'hung-node2.acme-cloud.io'),
    makeCred('relay|https://hung-node3.acme-cloud.io/v1|sk-hung-c3D4e5F6g7H8i9J0k1L2m3N4o5P6', 'hung-node3.acme-cloud.io'),
    makeCred('relay|https://hung-node4.acme-cloud.io/v1|sk-hung-d4E5f6G7h8I9j0K1l2M3n4O5p6Q7', 'hung-node4.acme-cloud.io'),
    makeCred('relay|https://ok-node5.acme-cloud.io/v1|sk-live-q1W2e3R4t5Y6u7I8o9P0a1S2d3F4', 'ok-node5.acme-cloud.io'),
  ];

  const classifier = new CredentialClassifierManager(
    db,
    undefined,
    async (item) => {
      if (item.secret.includes('sk-hung-')) {
        // Simulate a permanently stalled probe promise
        return await new Promise(() => {});
      }
      return {
        probed: true,
        tier: 'paid',
        sub_provider: 'OpenAI Relay',
        base_url: item.secret.split('|')[1] || '',
        summary: '实测中转可用',
        probe_mode: 'deep',
        http_status: 200,
      };
    },
    { sameOriginJitterRangeMs: [0, 0], perItemProbeTimeoutMs: 180 },
  );

  const t0 = Date.now();
  const res = await classifier.classifyCredentials(items, { force: true, mode: 'probe_only' });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 2_500, `classifyCredentials must never deadlock on hung workers, took ${elapsed}ms`);
  assert.equal(res.processed, items.length);
  assert.equal(res.probed, 2);

  const st = classifier.getStatus();
  assert.equal(st.running, false, 'running must reset to false after completion');
  assert.ok(Boolean(st.last_run_at), 'last_run_at must be populated after completion');

  const tagMap = db.getCredentialAiTagsMap();
  const behindHung = tagMap.get(computeCredentialTagKey(items[1]));
  const healthyOther = tagMap.get(computeCredentialTagKey(items[5]));
  assert.equal(behindHung?.tier, 'paid', 'key queued on same origin behind hung key must still probe cleanly');
  assert.equal(healthyOther?.tier, 'paid');

  // Verify subsequent large-batch / force run is NOT locked out
  const res2 = await classifier.classifyCredentials([items[5]], { force: true, mode: 'probe_only' });
  assert.equal(res2.probed, 1);
  assert.equal(classifier.getStatus().running, false);
});

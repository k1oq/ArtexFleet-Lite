import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { TunnelManager, type TunnelForwardChannel, type TunnelSSHConnection } from '../tunnel.js';

function createTempFleetContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tunnel-heal-'));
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
  return { dir, db, config };
}

function makeMockTunnelConnection(opts: {
  targetPort: number;
  shouldFailForward?: () => boolean;
  onForward?: () => void;
}): TunnelSSHConnection {
  let closed = false;
  const closeListeners = new Set<() => void>();
  const sockets = new Set<net.Socket>();

  return {
    isClosed: () => closed,
    onClose: (fn) => {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const s of sockets) {
        if (!s.destroyed) s.destroy();
      }
      sockets.clear();
      for (const fn of closeListeners) fn();
    },
    forwardOut: async (_srcIP, _srcPort, _dstIP, dstPort): Promise<TunnelForwardChannel> => {
      opts.onForward?.();
      if (closed) {
        throw new Error('SSH connection is closed');
      }
      if (opts.shouldFailForward?.()) {
        throw new Error('Channel open failure: half-dead SSH session');
      }
      const sock = net.createConnection({ host: '127.0.0.1', port: opts.targetPort || dstPort });
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', resolve);
        sock.once('error', reject);
      });
      const channel = sock as Duplex & { close?: () => void };
      channel.close = () => {
        if (!sock.destroyed) sock.destroy();
      };
      return channel;
    },
  };
}

async function startMockArtexServer(handlers?: {
  onRequest?: (pathname: string, req: http.IncomingMessage) => { status: number; body: unknown } | null;
}) {
  const counts = new Map<string, number>();
  const srv = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    counts.set(u.pathname, (counts.get(u.pathname) || 0) + 1);
    const custom = handlers?.onRequest?.(u.pathname, req);
    if (custom) {
      res.writeHead(custom.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(custom.body));
      return;
    }
    const json = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/api/auth/login') return json(200, { token: 'fresh-jwt-token' });
    if (u.pathname === '/api/stats') return json(200, { ok: true, engine_mode: 'idle' });
    if (u.pathname === '/api/tasks') return json(200, [{ id: 1, name: 'T1', status: 'running' }]);
    if (u.pathname === '/api/findings') return json(200, { findings: [] });
    if (u.pathname === '/api/findings/stats') return json(200, { total: 0 });
    if (u.pathname === '/api/intercept/pending') return json(200, { items: [] });
    if (u.pathname === '/api/stats/tokens') return json(200, {});
    if (u.pathname === '/api/llm/pool') return json(200, {});
    return json(200, { ok: true });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  return { srv, port, counts };
}

test('half-dead tunnel with isClosed()===false automatically tears down, reconnects on new localPort, and succeeds', async () => {
  const { dir, db, config } = createTempFleetContext();
  const mockArtex = await startMockArtexServer();
  let halfDeadConn1 = false;
  let connectCount = 0;

  const tunnels = new TunnelManager(db, async () => {
    connectCount++;
    const idx = connectCount;
    return makeMockTunnelConnection({
      targetPort: mockArtex.port,
      shouldFailForward: () => idx === 1 && halfDeadConn1,
    });
  });

  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  try {
    const node = db.createNode({
      name: '213-node',
      host: '198.51.100.21',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: mockArtex.port,
      access_mode: 'tunnel',
      ssh_password: 'ssh-pw',
      artex_password: 'artex-pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // 1. Healthy initial tunnel works on conn #1
    await orchestrator.syncClusterQuiet([node.id]);
    const t1 = tunnels.listTunnels()[0];
    assert.ok(t1, 'initial tunnel should be active');
    const firstPort = t1.localPort;
    const firstSeen = db.getNode(node.id)?.last_seen_at || '';
    assert.equal(connectCount, 1);
    assert.equal(db.getNode(node.id)?.status, 'running');

    // 2. Tunnel #1 becomes half-dead while conn.isClosed() remains false (matching 213 symptom)
    halfDeadConn1 = true;
    await new Promise((r) => setTimeout(r, 20));
    await orchestrator.syncClusterQuiet([node.id]);

    const t2 = tunnels.listTunnels()[0];
    assert.ok(t2, 'replacement tunnel should be active');
    assert.notEqual(t2.localPort, firstPort, 'should allocate fresh localPort on rebuilt tunnel');
    assert.equal(connectCount, 2, 'concurrent/retrying calls should rebuild only once');

    const afterNode = db.getNode(node.id);
    assert.equal(afterNode?.status, 'running');
    assert.equal(afterNode?.last_error, '');
    assert.notEqual(afterNode?.last_seen_at, firstSeen, 'last_seen_at must refresh via rebuilt tunnel');

    const tunnelLogs = db
      .listLogs({ node_id: node.id, limit: 20 })
      .events.filter((e) => e.title.includes('SSH 隧道异常'));
    assert.equal(tunnelLogs.length, 1, 'should emit a single tunnel reconnect warning log');
  } finally {
    tunnels.closeAll();
    mockArtex.srv.close();
    mockArtex.srv.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncSnapshot logs offline and recovery transitions once without repeating logs during sustained errors', async () => {
  const { dir, db, config } = createTempFleetContext();
  let backendDown = false;
  const mockArtex = await startMockArtexServer();
  const tunnels = new TunnelManager(db, async () =>
    makeMockTunnelConnection({
      targetPort: mockArtex.port,
      shouldFailForward: () => backendDown,
    }),
  );
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  try {
    const node = db.createNode({
      name: '213-log-node',
      host: '198.51.100.21',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: mockArtex.port,
      access_mode: 'tunnel',
      ssh_password: 'ssh-pw',
      artex_password: 'artex-pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // Healthy baseline
    await orchestrator.syncClusterQuiet([node.id]);
    assert.equal(db.getNode(node.id)?.status, 'running');

    // Outage #1 -> transitions running -> error and writes 1 offline warn log
    backendDown = true;
    await orchestrator.syncClusterQuiet([node.id]);
    assert.equal(db.getNode(node.id)?.status, 'error');
    const offlineLogs1 = db
      .listLogs({ node_id: node.id, limit: 20 })
      .events.filter((e) => e.title.includes('节点快照同步失败'));
    assert.equal(offlineLogs1.length, 1);

    // Outage #2 -> remains error and must NOT spam duplicate offline logs
    await orchestrator.syncClusterQuiet([node.id]);
    const offlineLogs2 = db
      .listLogs({ node_id: node.id, limit: 20 })
      .events.filter((e) => e.title.includes('节点快照同步失败'));
    assert.equal(offlineLogs2.length, 1);

    // Recovery -> transitions error -> running and writes 1 info recovery log
    backendDown = false;
    await orchestrator.syncClusterQuiet([node.id]);
    assert.equal(db.getNode(node.id)?.status, 'running');
    const recoverLogs = db
      .listLogs({ node_id: node.id, limit: 20 })
      .events.filter((e) => e.title.includes('节点同步已恢复正常'));
    assert.equal(recoverLogs.length, 1);
  } finally {
    tunnels.closeAll();
    mockArtex.srv.close();
    mockArtex.srv.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureJWT coalesces concurrent validation requests and invalidates short cache on HTTP 401', async () => {
  const { dir, db } = createTempFleetContext();
  let activeToken = 'jwt-v1';
  const mockArtex = await startMockArtexServer({
    onRequest: (pathname, req) => {
      if (pathname === '/api/auth/login') {
        activeToken = 'jwt-v2';
        return { status: 200, body: { token: activeToken } };
      }
      if (pathname === '/api/stats' || pathname === '/api/tasks') {
        const auth = req.headers.authorization || '';
        if (auth !== `Bearer ${activeToken}`) {
          return { status: 401, body: { error: 'token expired' } };
        }
      }
      return null;
    },
  });
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);

  try {
    const node = db.createNode({
      name: 'jwt-cache-node',
      host: '127.0.0.1',
      ssh_port: 22,
      ssh_user: 'root',
      artex_port: mockArtex.port,
      artex_url: `http://127.0.0.1:${mockArtex.port}`,
      access_mode: 'direct',
      artex_password: 'pw',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true, artex_jwt: 'jwt-v1' });

    // 6 concurrent ensureJWT calls share 1 /api/stats probe
    const tokens = await Promise.all(Array.from({ length: 6 }, () => artexClient.ensureJWT(node)));
    assert.deepEqual(tokens, Array(6).fill('jwt-v1'));
    assert.equal(mockArtex.counts.get('/api/stats'), 1);

    // Subsequent ensureJWT within TTL uses cached token without hitting /api/stats
    assert.equal(await artexClient.ensureJWT(node), 'jwt-v1');
    assert.equal(mockArtex.counts.get('/api/stats'), 1);

    // Server rotates token -> listTasks receives 401 -> clears cached JWT -> next ensureJWT re-logins
    activeToken = 'jwt-v2';
    await assert.rejects(() => artexClient.listTasks(node), /401/);
    const refreshed = await artexClient.ensureJWT(node);
    assert.equal(refreshed, 'jwt-v2');
    assert.equal(mockArtex.counts.get('/api/auth/login'), 1);
  } finally {
    tunnels.closeAll();
    mockArtex.srv.close();
    mockArtex.srv.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

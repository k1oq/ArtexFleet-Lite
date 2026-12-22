import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import type { FleetDB } from './db.js';
import { SSHConnection } from './ssh.js';
import {
  defaultProbeHttpRequest,
  sendProbeHttpRequest,
  type ProbeHttpRequestFn,
  type ProbeHttpResponse,
} from './credential-prober.js';
import type { TunnelManager } from './tunnel.js';
import type { NodePublic, NodeSecrets } from './types.js';

export interface SSHConnectionLike {
  isClosed(): boolean;
  close(): void;
  onClose(fn: () => void): () => void;
  forwardOut(srcIP: string, srcPort: number, dstIP: string, dstPort: number): Promise<Duplex>;
}

export interface ProbeEgressRouterOptions {
  connectFn?: (node: NodePublic, secrets: NodeSecrets) => Promise<SSHConnectionLike>;
  directHttpRequest?: ProbeHttpRequestFn;
  idleTtlMs?: number;
  nodeCooldownMs?: number;
}

interface PooledConnection {
  nodeId: string;
  conn: SSHConnectionLike;
  lastUsedAt: number;
  unsubscribeClose: () => void;
}

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_CONNECT_COOLDOWN_MS = 60_000;
const PROHIBITED_FORWARD_COOLDOWN_MS = 5 * 60_000;

function ensureSocketShim(channel: Duplex): net.Socket {
  const sock = channel as unknown as net.Socket & Record<string, unknown>;
  if (typeof sock.setTimeout !== 'function') sock.setTimeout = () => sock;
  if (typeof sock.setNoDelay !== 'function') sock.setNoDelay = () => sock;
  if (typeof sock.setKeepAlive !== 'function') sock.setKeepAlive = () => sock;
  if (typeof sock.ref !== 'function') sock.ref = () => sock;
  if (typeof sock.unref !== 'function') sock.unref = () => sock;
  if (typeof sock.address !== 'function') {
    sock.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 0 });
  }
  return sock;
}

function isForwardProhibitedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /administratively prohibited|forwarding disabled|not permitted/i.test(msg);
}

function isTargetSideForwardError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /open failed|connect failed|connection refused|name or service not known|no route to host|timed out/i.test(
    msg,
  );
}

export class ProbeEgressRouter {
  private readonly connectFn: (node: NodePublic, secrets: NodeSecrets) => Promise<SSHConnectionLike>;
  private readonly directHttpRequest: ProbeHttpRequestFn;
  private readonly idleTtlMs: number;
  private readonly nodeCooldownMs: number;
  private readonly pooled = new Map<string, PooledConnection>();
  private readonly pendingConnects = new Map<string, Promise<SSHConnectionLike>>();
  private readonly nodeCooldownUntil = new Map<string, number>();
  private readonly reaperTimer: NodeJS.Timeout;

  public routedRequests = 0;
  public fallbackRequests = 0;

  constructor(
    private readonly db: FleetDB,
    private readonly tunnels?: TunnelManager | null,
    opts?: ProbeEgressRouterOptions,
  ) {
    this.connectFn = opts?.connectFn ?? ((node, secrets) => SSHConnection.connect(node, secrets, 12_000));
    this.directHttpRequest = opts?.directHttpRequest ?? defaultProbeHttpRequest;
    this.idleTtlMs = opts?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.nodeCooldownMs = opts?.nodeCooldownMs ?? DEFAULT_CONNECT_COOLDOWN_MS;
    this.reaperTimer = setInterval(() => {
      this.pruneIdleConnections();
    }, 60_000);
    this.reaperTimer.unref();
  }

  listEligibleNodes(): NodePublic[] {
    return this.db
      .listNodes()
      .filter((n) => n.status === 'running' && Boolean((n.host || '').trim()) && Boolean(this.db.getNodeSecrets(n.id)))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  getAvailableNodeCount(): number {
    const now = Date.now();
    return this.listEligibleNodes().filter((n) => (this.nodeCooldownUntil.get(n.id) ?? 0) <= now).length;
  }

  pickNodeForAffinity(affinityKey: string, excludeIds?: Set<string>): NodePublic | null {
    const now = Date.now();
    const candidates = this.listEligibleNodes().filter(
      (n) => !excludeIds?.has(n.id) && (this.nodeCooldownUntil.get(n.id) ?? 0) <= now,
    );
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const digest = crypto.createHash('sha256').update(affinityKey || 'default').digest();
    const idx = digest.readUInt32BE(0) % candidates.length;
    return candidates[idx] || candidates[0];
  }

  private markCooldown(nodeId: string, durationMs: number): void {
    const until = Date.now() + durationMs;
    const prev = this.nodeCooldownUntil.get(nodeId) ?? 0;
    if (until > prev) {
      this.nodeCooldownUntil.set(nodeId, until);
    }
    this.evictPooled(nodeId);
  }

  private evictPooled(nodeId: string): void {
    const entry = this.pooled.get(nodeId);
    if (!entry) return;
    this.pooled.delete(nodeId);
    entry.unsubscribeClose();
    entry.conn.close();
  }

  private pruneIdleConnections(): void {
    const now = Date.now();
    for (const [nodeId, entry] of Array.from(this.pooled.entries())) {
      if (entry.conn.isClosed() || now - entry.lastUsedAt >= this.idleTtlMs) {
        this.evictPooled(nodeId);
      }
    }
  }

  async getOrConnect(node: NodePublic): Promise<{ conn: SSHConnectionLike; borrowed: boolean }> {
    const tunnelConn = this.tunnels?.getActiveConnection(node.id);
    if (tunnelConn && !tunnelConn.isClosed()) {
      return { conn: tunnelConn, borrowed: true };
    }

    const existing = this.pooled.get(node.id);
    if (existing && !existing.conn.isClosed()) {
      existing.lastUsedAt = Date.now();
      return { conn: existing.conn, borrowed: false };
    }
    if (existing) {
      this.evictPooled(node.id);
    }

    const inflight = this.pendingConnects.get(node.id);
    if (inflight) {
      const conn = await inflight;
      return { conn, borrowed: false };
    }

    const secrets = this.db.getNodeSecrets(node.id);
    if (!secrets) {
      throw new Error(`节点凭据缺失: ${node.id}`);
    }

    const connectPromise = (async () => {
      const conn = await this.connectFn(node, secrets);
      const unsubscribeClose = conn.onClose(() => {
        const cur = this.pooled.get(node.id);
        if (cur?.conn === conn) {
          this.pooled.delete(node.id);
        }
      });
      this.pooled.set(node.id, {
        nodeId: node.id,
        conn,
        lastUsedAt: Date.now(),
        unsubscribeClose,
      });
      return conn;
    })().finally(() => {
      if (this.pendingConnects.get(node.id) === connectPromise) {
        this.pendingConnects.delete(node.id);
      }
    });

    this.pendingConnects.set(node.id, connectPromise);
    const conn = await connectPromise;
    return { conn, borrowed: false };
  }

  async executeOverSshChannel(
    conn: SSHConnectionLike,
    req: {
      url: string;
      method: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
    },
  ): Promise<ProbeHttpResponse> {
    const parsed = new URL(req.url);
    const isHttps = parsed.protocol === 'https:';
    const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const timeoutMs = req.timeoutMs ?? 10_000;

    let forwardTimer: NodeJS.Timeout | undefined;
    const channel = await Promise.race([
      conn.forwardOut('127.0.0.1', 0, parsed.hostname, port),
      new Promise<never>((_, reject) => {
        forwardTimer = setTimeout(() => reject(new Error('SSH forwardOut timeout')), Math.min(timeoutMs, 10_000));
        forwardTimer.unref();
      }),
    ]).finally(() => {
      if (forwardTimer) clearTimeout(forwardTimer);
    });

    const destroyChannel = () => {
      try {
        if (!channel.destroyed) channel.destroy();
      } catch {
        // ignore
      }
    };

    let tlsSock: tls.TLSSocket | null = null;
    try {
      if (isHttps) {
        const channelSock = ensureSocketShim(channel);
        channel.on('error', (err) => {
          if (tlsSock && !tlsSock.destroyed) tlsSock.destroy(err);
        });
        const servername = net.isIP(parsed.hostname) ? undefined : parsed.hostname;
        tlsSock = tls.connect({
          socket: channelSock,
          ...(servername ? { servername } : {}),
        });
        tlsSock.once('close', destroyChannel);
        return await sendProbeHttpRequest(req, () => tlsSock!);
      }

      const rawSock = ensureSocketShim(channel);
      rawSock.once('close', destroyChannel);
      return await sendProbeHttpRequest(req, () => rawSock);
    } catch (err) {
      if (tlsSock && !tlsSock.destroyed) {
        try {
          tlsSock.destroy();
        } catch {
          // ignore
        }
      }
      destroyChannel();
      throw err;
    }
  }

  /**
   * Opens a raw TCP forwardOut channel through an affinity-selected online child node.
   * Used by Master's private loopback EgressProxyBridge so the standalone probe microservice
   * can leverage Master's child-node egress without ever seeing node SSH credentials.
   */
  async openRawChannel(
    affinityKey: string,
    targetHost: string,
    targetPort: number,
    timeoutMs = 10_000,
  ): Promise<{ channel: Duplex; nodeId: string } | null> {
    const triedNodes = new Set<string>();
    for (let attempt = 0; attempt < 2; attempt++) {
      const node = this.pickNodeForAffinity(affinityKey, triedNodes);
      if (!node) break;
      triedNodes.add(node.id);

      let acquired: { conn: SSHConnectionLike; borrowed: boolean };
      try {
        acquired = await this.getOrConnect(node);
      } catch {
        this.markCooldown(node.id, this.nodeCooldownMs);
        continue;
      }

      let forwardTimer: NodeJS.Timeout | undefined;
      try {
        const channel = await Promise.race([
          acquired.conn.forwardOut('127.0.0.1', 0, targetHost, targetPort),
          new Promise<never>((_, reject) => {
            forwardTimer = setTimeout(
              () => reject(new Error('SSH forwardOut timeout')),
              Math.min(timeoutMs, 10_000),
            );
            forwardTimer.unref();
          }),
        ]).finally(() => {
          if (forwardTimer) clearTimeout(forwardTimer);
        });
        if (!acquired.borrowed) {
          const pooled = this.pooled.get(node.id);
          if (pooled) pooled.lastUsedAt = Date.now();
        }
        this.routedRequests += 1;
        return { channel, nodeId: node.id };
      } catch (err) {
        if (isForwardProhibitedError(err)) {
          this.markCooldown(node.id, PROHIBITED_FORWARD_COOLDOWN_MS);
          continue;
        }
        if (isTargetSideForwardError(err)) {
          this.fallbackRequests += 1;
          return null;
        }
        this.markCooldown(node.id, this.nodeCooldownMs);
      }
    }
    this.fallbackRequests += 1;
    return null;
  }

  createHttpRequestForKey(affinityKey: string, opts?: { allowDirectFallback?: boolean }): ProbeHttpRequestFn {
    const allowDirect = opts?.allowDirectFallback !== false;
    return async (req) => {
      const triedNodes = new Set<string>();
      for (let attempt = 0; attempt < 2; attempt++) {
        const node = this.pickNodeForAffinity(affinityKey, triedNodes);
        if (!node) break;
        triedNodes.add(node.id);

        let acquired: { conn: SSHConnectionLike; borrowed: boolean };
        try {
          acquired = await this.getOrConnect(node);
        } catch {
          this.markCooldown(node.id, this.nodeCooldownMs);
          continue;
        }

        try {
          const res = await this.executeOverSshChannel(acquired.conn, req);
          if (!acquired.borrowed) {
            const pooled = this.pooled.get(node.id);
            if (pooled) pooled.lastUsedAt = Date.now();
          }
          this.routedRequests += 1;
          return res;
        } catch (err) {
          if (isForwardProhibitedError(err)) {
            this.markCooldown(node.id, PROHIBITED_FORWARD_COOLDOWN_MS);
            continue;
          }
          if (isTargetSideForwardError(err)) {
            if (!allowDirect) throw err;
            this.fallbackRequests += 1;
            return await this.directHttpRequest(req);
          }
          if (!allowDirect) throw err;
          this.fallbackRequests += 1;
          return await this.directHttpRequest(req);
        }
      }

      if (!allowDirect) {
        throw new Error('没有可用的在线子机出口节点');
      }
      this.fallbackRequests += 1;
      return await this.directHttpRequest(req);
    };
  }

  closeAll(): void {
    clearInterval(this.reaperTimer);
    for (const nodeId of Array.from(this.pooled.keys())) {
      this.evictPooled(nodeId);
    }
  }
}

import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { FleetDB } from './db.js';
import { SSHConnection } from './ssh.js';
import type { NodePublic, NodeSecrets, TunnelInfo } from './types.js';

export type TunnelForwardChannel = Duplex & { close?: () => void };

export interface TunnelSSHConnection {
  isClosed(): boolean;
  onClose(fn: () => void): () => void;
  close(): void;
  forwardOut(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
    timeoutMs?: number,
  ): Promise<TunnelForwardChannel>;
}

interface ActiveTunnel {
  info: TunnelInfo;
  server: net.Server;
  conn: TunnelSSHConnection;
  consecutiveForwardFailures: number;
}

export class TunnelManager {
  private readonly db: FleetDB;
  private readonly connectFn: (node: NodePublic, secrets: NodeSecrets) => Promise<TunnelSSHConnection>;
  private readonly active = new Map<string, ActiveTunnel>();
  private readonly pending = new Map<string, Promise<TunnelInfo>>();
  private readonly lastReconnectLogAt = new Map<string, number>();

  constructor(
    db: FleetDB,
    connectFn?: (node: NodePublic, secrets: NodeSecrets) => Promise<TunnelSSHConnection>,
  ) {
    this.db = db;
    this.connectFn = connectFn ?? ((node, secrets) => SSHConnection.connect(node, secrets));
  }

  listTunnels(): TunnelInfo[] {
    return Array.from(this.active.values()).map((t) => t.info);
  }

  getActiveConnection(nodeId: string): SSHConnection | null {
    const existing = this.active.get(nodeId);
    if (existing && !existing.conn.isClosed()) {
      return existing.conn instanceof SSHConnection
        ? existing.conn
        : (existing.conn as unknown as SSHConnection);
    }
    return null;
  }

  async ensureTunnel(nodeId: string): Promise<TunnelInfo> {
    const existing = this.active.get(nodeId);
    if (existing && !existing.conn.isClosed() && existing.server.listening) {
      return existing.info;
    }
    if (existing) {
      this.closeTunnel(nodeId);
    }

    const inflight = this.pending.get(nodeId);
    if (inflight) return inflight;

    const promise = this.createTunnel(nodeId).finally(() => {
      this.pending.delete(nodeId);
    });
    this.pending.set(nodeId, promise);
    return promise;
  }

  /**
   * Race-safely tear down a stale or half-dead tunnel when a request fails.
   * Only closes if the currently registered localPort matches `failedLocalPort`
   * so concurrent callers never destroy a newly rebuilt tunnel.
   */
  invalidateTunnel(nodeId: string, failedLocalPort?: number, reason?: string): boolean {
    const entry = this.active.get(nodeId);
    if (!entry) return false;
    if (failedLocalPort !== undefined && entry.info.localPort !== failedLocalPort) {
      return false;
    }
    const closed = this.closeTunnel(nodeId);
    if (closed && reason) {
      const now = Date.now();
      const prevAt = this.lastReconnectLogAt.get(nodeId) ?? 0;
      if (now - prevAt >= 60_000) {
        this.lastReconnectLogAt.set(nodeId, now);
        this.db.addLog({
          level: 'warn',
          category: 'node',
          node_id: entry.info.nodeId,
          node_name: entry.info.nodeName,
          title: `SSH 隧道异常，已自动断开准备重连 (旧端口 ${entry.info.localPort})`,
          detail: reason,
        });
      }
    }
    return closed;
  }

  private async createTunnel(nodeId: string): Promise<TunnelInfo> {
    const node = this.db.getNode(nodeId);
    const secrets = this.db.getNodeSecrets(nodeId);
    if (!node || !secrets) {
      throw new Error(`节点不存在: ${nodeId}`);
    }

    const conn = await this.connectFn(node, secrets);
    let entryRef: ActiveTunnel | null = null;

    const server = net.createServer((socket) => {
      socket.setNoDelay(true);
      socket.setTimeout(120_000, () => {
        if (!socket.destroyed) socket.destroy();
      });

      conn
        .forwardOut('127.0.0.1', socket.remotePort || 0, '127.0.0.1', node.artex_port, 10_000)
        .then((channel) => {
          if (entryRef) {
            entryRef.consecutiveForwardFailures = 0;
          }
          if (socket.destroyed) {
            try {
              channel.close?.();
              channel.destroy();
            } catch {
              // ignore
            }
            return;
          }

          socket.pipe(channel);
          channel.pipe(socket);

          let cleaned = false;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            if (!socket.destroyed) socket.destroy();
            try {
              channel.close?.();
            } catch {
              // ignore
            }
            try {
              channel.destroy();
            } catch {
              // ignore
            }
          };

          socket.on('error', cleanup);
          channel.on('error', cleanup);
          socket.on('close', cleanup);
          channel.on('close', cleanup);
        })
        .catch((err) => {
          if (!socket.destroyed) socket.destroy();
          if (entryRef) {
            entryRef.consecutiveForwardFailures += 1;
            if (conn.isClosed() || entryRef.consecutiveForwardFailures >= 3) {
              const reason = err instanceof Error ? err.message : String(err);
              this.invalidateTunnel(node.id, entryRef.info.localPort, reason);
            }
          }
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      conn.close();
      throw new Error('无法分配本地隧道端口');
    }

    const info: TunnelInfo = {
      nodeId: node.id,
      nodeName: node.name,
      localPort: addr.port,
      remoteHost: node.host,
      remotePort: node.artex_port,
      url: `http://127.0.0.1:${addr.port}`,
      createdAt: new Date().toISOString(),
    };

    const entry: ActiveTunnel = { info, server, conn, consecutiveForwardFailures: 0 };
    entryRef = entry;
    this.active.set(nodeId, entry);

    const teardown = () => {
      if (this.active.get(nodeId) === entry) {
        this.active.delete(nodeId);
      }
      try {
        server.close();
      } catch {
        // ignore
      }
    };

    conn.onClose(teardown);
    server.on('close', () => {
      if (this.active.get(nodeId) === entry) {
        this.active.delete(nodeId);
      }
      conn.close();
    });

    return info;
  }

  closeTunnel(nodeId: string): boolean {
    const entry = this.active.get(nodeId);
    if (!entry) return false;
    this.active.delete(nodeId);
    try {
      entry.server.close();
    } catch {
      // ignore
    }
    entry.conn.close();
    return true;
  }

  closeAll(): void {
    for (const nodeId of Array.from(this.active.keys())) {
      this.closeTunnel(nodeId);
    }
  }
}

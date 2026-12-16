import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { ProbeEgressRouter } from './probe-egress-router.js';

/**
 * Private Master-only loopback HTTP/HTTPS CONNECT proxy bridge.
 *
 * - Listens exclusively on 127.0.0.1:<ephemeral-port> with a per-process 256-bit random auth secret.
 * - Never logged or exposed to any API or external caller.
 * - Allows Master to pass an ephemeral proxy_url into the standalone artex-probe-service so Master's
 *   own probes continue using the 7 child nodes via SSH forwardOut, while external users of the probe
 *   service remain completely isolated from Master's fleet.
 */
export class EgressProxyBridge {
  private readonly authToken = crypto.randomBytes(32).toString('hex');
  private readonly expectedHeader: string;
  private server: http.Server | null = null;
  private listenPort = 0;
  private startPromise: Promise<string> | null = null;

  public connectRequests = 0;
  public httpRequests = 0;

  constructor(private readonly egressRouter: ProbeEgressRouter) {
    this.expectedHeader = `Basic ${Buffer.from(`fleet:${this.authToken}`, 'utf8').toString('base64')}`;
  }

  private verifyAuth(headerVal: string | string[] | undefined): boolean {
    const provided = Array.isArray(headerVal) ? headerVal[0] || '' : headerVal || '';
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(this.expectedHeader, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async ensureStarted(): Promise<string> {
    if (this.server && this.listenPort > 0) {
      return `http://fleet:${this.authToken}@127.0.0.1:${this.listenPort}`;
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<string>((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        if (!this.verifyAuth(req.headers['proxy-authorization'])) {
          res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="fleet-egress"' });
          res.end('Proxy Authentication Required');
          return;
        }
        const targetUrl = String(req.url || '').trim();
        if (!/^https?:\/\//i.test(targetUrl)) {
          res.writeHead(400);
          res.end('Bad Request');
          return;
        }
        this.httpRequests += 1;
        const affinity =
          String(req.headers['x-egress-affinity'] || '').trim() ||
          (() => {
            try {
              return new URL(targetUrl).hostname;
            } catch {
              return 'default';
            }
          })();

        const chunks: Buffer[] = [];
        let total = 0;
        req.on('data', (c: Buffer) => {
          if (total < 512 * 1024) {
            chunks.push(c);
            total += c.length;
          }
        });
        req.on('end', async () => {
          const forwardHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            const lk = k.toLowerCase();
            if (
              lk === 'proxy-authorization' ||
              lk === 'proxy-connection' ||
              lk === 'x-egress-affinity' ||
              lk === 'host' ||
              lk === 'content-length' ||
              lk === 'connection'
            ) {
              continue;
            }
            if (typeof v === 'string') forwardHeaders[k] = v;
            else if (Array.isArray(v) && v.length > 0) forwardHeaders[k] = v.join(', ');
          }
          const method = String(req.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
          const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined;
          try {
            const httpFn = this.egressRouter.createHttpRequestForKey(affinity, { allowDirectFallback: true });
            const out = await httpFn({
              url: targetUrl,
              method,
              headers: forwardHeaders,
              ...(body !== undefined ? { body } : {}),
              timeoutMs: 15_000,
            });
            const outHeaders: Record<string, string | string[]> = {};
            for (const [hk, hv] of Object.entries(out.headers)) {
              const lhk = hk.toLowerCase();
              if (lhk === 'transfer-encoding' || lhk === 'connection' || lhk === 'content-encoding') continue;
              if (hv !== undefined) outHeaders[hk] = hv;
            }
            const outBuf = Buffer.from(out.body, 'utf8');
            outHeaders['content-length'] = String(outBuf.length);
            res.writeHead(out.status || 502, outHeaders);
            res.end(outBuf);
          } catch (err) {
            if (!res.headersSent) {
              const rawCode =
                err && typeof err === 'object' && typeof (err as NodeJS.ErrnoException).code === 'string'
                  ? (err as NodeJS.ErrnoException).code!.replace(/[^\w-]/g, '').slice(0, 40)
                  : '';
              res.writeHead(502, rawCode ? { 'X-Proxy-Error-Code': rawCode } : undefined);
              res.end(err instanceof Error ? err.message.slice(0, 120) : 'Bad Gateway');
            }
          }
        });
      });

      srv.on('connect', (req, clientSocket, head) => {
        if (!this.verifyAuth(req.headers['proxy-authorization'])) {
          clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fleet-egress"\r\n\r\n');
          clientSocket.destroy();
          return;
        }
        const rawTarget = String(req.url || '').trim();
        const lastColon = rawTarget.lastIndexOf(':');
        if (lastColon <= 0) {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          clientSocket.destroy();
          return;
        }
        const targetHost = rawTarget.slice(0, lastColon).replace(/^\[|\]$/g, '');
        const targetPort = Number.parseInt(rawTarget.slice(lastColon + 1), 10);
        if (!targetHost || !Number.isFinite(targetPort) || targetPort <= 0 || targetPort > 65535) {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          clientSocket.destroy();
          return;
        }
        this.connectRequests += 1;
        const affinity = String(req.headers['x-egress-affinity'] || '').trim() || targetHost;

        void (async () => {
          const opened = await this.egressRouter.openRawChannel(affinity, targetHost, targetPort, 10_000);
          if (opened) {
            const upstream = opened.channel;
            const cleanup = () => {
              try {
                if (!upstream.destroyed) upstream.destroy();
              } catch {
                // ignore
              }
              try {
                if (!clientSocket.destroyed) clientSocket.destroy();
              } catch {
                // ignore
              }
            };
            upstream.on('error', cleanup);
            clientSocket.on('error', cleanup);
            upstream.on('close', cleanup);
            clientSocket.on('close', cleanup);
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length > 0) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
            return;
          }

          // No eligible child node available -> direct TCP fallback so probing stays reliable.
          const directSock = net.connect({ host: targetHost, port: targetPort });
          const cleanupDirect = () => {
            try {
              if (!directSock.destroyed) directSock.destroy();
            } catch {
              // ignore
            }
            try {
              if (!clientSocket.destroyed) clientSocket.destroy();
            } catch {
              // ignore
            }
          };
          directSock.setTimeout(15_000, cleanupDirect);
          directSock.once('connect', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length > 0) directSock.write(head);
            directSock.pipe(clientSocket);
            clientSocket.pipe(directSock);
          });
          directSock.on('error', (err: NodeJS.ErrnoException) => {
            if (!clientSocket.destroyed) {
              try {
                const rawCode =
                  err && typeof err.code === 'string' ? err.code.replace(/[^\w-]/g, '').slice(0, 40) : '';
                clientSocket.write(
                  `HTTP/1.1 502 Bad Gateway\r\n${rawCode ? `X-Proxy-Error-Code: ${rawCode}\r\n` : ''}\r\n`,
                );
              } catch {
                // ignore
              }
            }
            cleanupDirect();
          });
          clientSocket.on('error', cleanupDirect);
          clientSocket.on('close', cleanupDirect);
        })();
      });

      srv.once('error', (err) => {
        this.startPromise = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          this.startPromise = null;
          reject(new Error('EgressProxyBridge failed to bind loopback port'));
          return;
        }
        this.server = srv;
        this.listenPort = addr.port;
        srv.unref();
        resolve(`http://fleet:${this.authToken}@127.0.0.1:${this.listenPort}`);
      });
    });

    return this.startPromise;
  }

  close(): void {
    const srv = this.server;
    this.server = null;
    this.listenPort = 0;
    this.startPromise = null;
    if (srv) {
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
  }
}

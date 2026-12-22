import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import {
  isSafePublicProbeUrl,
  sendProbeHttpRequest,
  type ProbeHttpRequestFn,
  type ProbeHttpResponse,
} from './prober.js';

export function collectLocalNonLoopbackIps(): Set<string> {
  const out = new Set<string>();
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const entry of entries || []) {
        if (!entry || entry.internal) continue;
        if (entry.address) out.add(entry.address.toLowerCase());
      }
    }
  } catch {
    // ignore interface lookup failures
  }
  return out;
}

export function isBlockedSelfTarget(rawUrl: string, blockedHosts: ReadonlySet<string>): boolean {
  if (blockedHosts.size === 0) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return blockedHosts.has(host);
  } catch {
    return false;
  }
}

export function validateProxyUrl(
  rawProxyUrl: string,
  opts?: { allowLoopbackProxy?: boolean },
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = (rawProxyUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'proxy_url 为空' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'proxy_url 格式无效，请使用 http://host:port 或 http://user:pass@host:port' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'proxy_url 目前仅支持 http:// 或 https:// 代理协议' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (isLoopback && !opts?.allowLoopbackProxy) {
    return { ok: false, error: '当前服务模式禁止使用本机回环 proxy_url' };
  }
  return { ok: true, url: parsed };
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

async function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  affinityKey?: string,
): Promise<net.Socket> {
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
  const authHeader = buildProxyAuthHeader(proxyUrl);

  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, sock?: net.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else if (sock) resolve(sock);
      else reject(new Error('CONNECT failed'));
    };

    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
      'Proxy-Connection': 'Keep-Alive',
    };
    if (authHeader) headers['Proxy-Authorization'] = authHeader;
    if (affinityKey) headers['X-Egress-Affinity'] = affinityKey.slice(0, 128);

    const req = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`));
      finish(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref();

    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        const rawCode = res.headers['x-proxy-error-code'];
        const proxyErrCode = (Array.isArray(rawCode) ? String(rawCode[0] || '') : String(rawCode || ''))
          .replace(/[^\w-]/g, '')
          .trim();
        socket.destroy();
        const err = new Error(
          `Proxy CONNECT rejected (${res.statusCode ?? 0}${proxyErrCode ? `: ${proxyErrCode}` : ''})`,
        ) as NodeJS.ErrnoException;
        if (proxyErrCode) err.code = proxyErrCode;
        finish(err);
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      finish(undefined, socket);
    });

    req.once('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.once('timeout', () => {
      req.destroy(new Error('Proxy CONNECT timeout'));
      finish(new Error('Proxy CONNECT timeout'));
    });
    req.once('close', () => {
      setImmediate(() => {
        if (!settled) finish(new Error('Proxy CONNECT closed before tunnel established'));
      });
    });
    req.end();
  });
}

async function sendPlainHttpViaProxy(
  proxyUrl: URL,
  req: {
    url: string;
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  affinityKey?: string,
): Promise<ProbeHttpResponse> {
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
  const target = new URL(req.url);
  const timeoutMs = req.timeoutMs ?? 12_000;
  const bodyBuf = req.body !== undefined ? Buffer.from(req.body, 'utf8') : undefined;
  const authHeader = buildProxyAuthHeader(proxyUrl);

  const headers: Record<string, string> = {
    Host: target.host,
    Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    'User-Agent': 'artex-probe-service/1.0',
    ...(req.headers || {}),
  };
  if (authHeader) headers['Proxy-Authorization'] = authHeader;
  if (affinityKey) headers['X-Egress-Affinity'] = affinityKey.slice(0, 128);
  if (bodyBuf !== undefined) {
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    headers['Content-Length'] = String(bodyBuf.length);
  }

  return new Promise<ProbeHttpResponse>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error, res?: ProbeHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else if (res) resolve(res);
    };

    const httpReq = http.request(
      {
        host: proxyUrl.hostname,
        port: proxyPort,
        method: req.method,
        path: req.url,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const finishFromRes = (destroyEarly = false) => {
          const status = res.statusCode ?? 0;
          const rawCode = res.headers['x-proxy-error-code'];
          const proxyErrCode = (Array.isArray(rawCode) ? String(rawCode[0] || '') : String(rawCode || ''))
            .replace(/[^\w-]/g, '')
            .trim();
          if (destroyEarly) {
            try {
              if (!res.destroyed) res.destroy();
            } catch {
              // ignore
            }
          }
          if (status === 502 && proxyErrCode) {
            const err = new Error(`Proxy HTTP rejected (${status}: ${proxyErrCode})`) as NodeJS.ErrnoException;
            err.code = proxyErrCode;
            done(err);
            return;
          }
          done(undefined, {
            status,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers as Record<string, string | string[] | undefined>,
          });
        };
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          if (total < 131072) {
            const remain = 131072 - total;
            chunks.push(chunk.length <= remain ? chunk : chunk.subarray(0, remain));
          }
          total += chunk.length;
          if (total >= 131072) {
            finishFromRes(true);
          }
        });
        res.on('end', () => finishFromRes(false));
        res.on('aborted', () => done(new Error('Proxy HTTP response aborted')));
        res.on('error', (err) => done(err instanceof Error ? err : new Error(String(err))));
        res.on('close', () => {
          setImmediate(() => {
            if (settled) return;
            if (res.complete) finishFromRes(false);
            else done(new Error('Proxy HTTP response closed prematurely'));
          });
        });
      },
    );

    const timer = setTimeout(() => {
      httpReq.destroy(new Error(`Proxy HTTP timeout (${timeoutMs}ms)`));
      done(new Error(`Proxy HTTP timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref();

    httpReq.once('error', (err) => done(err instanceof Error ? err : new Error(String(err))));
    httpReq.once('close', () => {
      setImmediate(() => {
        if (!settled && (httpReq.destroyed || Boolean(httpReq.socket?.destroyed))) {
          done(new Error('Proxy HTTP request closed without response'));
        }
      });
    });
    if (bodyBuf !== undefined) httpReq.write(bodyBuf);
    httpReq.end();
  });
}

export function createGuardedHttpRequest(opts: {
  proxyUrl?: URL | null;
  affinityKey?: string;
  blockedHosts: ReadonlySet<string>;
  allowPrivateTargets?: boolean;
}): ProbeHttpRequestFn {
  return async (req) => {
    if (!opts.allowPrivateTargets) {
      if (!isSafePublicProbeUrl(req.url, false) || isBlockedSelfTarget(req.url, opts.blockedHosts)) {
        throw new Error('Blocked unsafe or self target URL');
      }
    }

    if (!opts.proxyUrl) {
      return sendProbeHttpRequest(req);
    }

    const parsed = new URL(req.url);
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps) {
      return sendPlainHttpViaProxy(opts.proxyUrl, req, opts.affinityKey);
    }

    const targetPort = parsed.port ? Number(parsed.port) : 443;
    const timeoutMs = req.timeoutMs ?? 12_000;
    const tunnelSock = await openHttpConnectTunnel(
      opts.proxyUrl,
      parsed.hostname,
      targetPort,
      Math.min(timeoutMs, 10_000),
      opts.affinityKey,
    );

    const destroyTunnel = () => {
      try {
        if (!tunnelSock.destroyed) tunnelSock.destroy();
      } catch {
        // ignore
      }
    };

    let tlsSock: tls.TLSSocket | null = null;
    try {
      const servername = net.isIP(parsed.hostname) ? undefined : parsed.hostname;
      tunnelSock.on('error', (err) => {
        if (tlsSock && !tlsSock.destroyed) tlsSock.destroy(err);
      });
      tlsSock = tls.connect({
        socket: tunnelSock,
        ...(servername ? { servername } : {}),
      });
      tlsSock.once('close', destroyTunnel);
      return await sendProbeHttpRequest(req, () => tlsSock!);
    } catch (err) {
      if (tlsSock && !tlsSock.destroyed) {
        try {
          tlsSock.destroy();
        } catch {
          // ignore
        }
      }
      destroyTunnel();
      throw err;
    }
  };
}

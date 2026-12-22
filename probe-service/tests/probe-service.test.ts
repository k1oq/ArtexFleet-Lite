import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { createProbeServer, isDirectLoopbackCaller, isLoopbackRemoteAddress } from '../src/server.js';
import { sendProbeHttpRequest, type ProbeHttpResponse } from '../src/prober.js';

function mockResp(status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse {
  return {
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  };
}

test('probe-service exposes health, defaults, UI, and probes multi-provider keys with flagship targets', async () => {
  const seenProxyUrls: Array<string | null> = [];
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: ({ proxyUrl }) => {
      seenProxyUrls.push(proxyUrl ? proxyUrl.toString() : null);
      return async (req) => {
        if (req.url === 'https://api.openai.com/v1/models') {
          return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-4o' }] });
        }
        if (req.url === 'https://api.openai.com/v1/chat/completions') {
          const parsed = JSON.parse(req.body || '{}') as { model?: string; max_completion_tokens?: number };
          assert.equal(parsed.model, 'gpt-6.3-astra');
          assert.equal(parsed.max_completion_tokens, 16);
          return mockResp(
            200,
            { choices: [{ message: { content: '1' } }] },
            { 'x-ratelimit-limit-tokens': '30000000', 'x-ratelimit-limit-requests': '10000' },
          );
        }
        if (req.url === 'https://api.anthropic.com/v1/models') {
          return mockResp(200, { data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-4-6' }] });
        }
        if (req.url === 'https://api.anthropic.com/v1/messages') {
          const parsed = JSON.parse(req.body || '{}') as { model?: string };
          if (parsed.model === 'claude-fable-5-2') {
            return mockResp(404, { error: { type: 'not_found_error', message: 'not found' } });
          }
          return mockResp(200, { id: 'msg_1', type: 'message', content: [{ type: 'text', text: '1' }] });
        }
        return mockResp(404, { error: `unexpected ${req.url}` });
      };
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const hRes = await fetch(`${baseUrl}/v1/health`);
    assert.equal(hRes.status, 200);
    const hJson = (await hRes.json()) as { ok: boolean; service: string };
    assert.equal(hJson.ok, true);
    assert.equal(hJson.service, 'artex-probe-service');

    const dRes = await fetch(`${baseUrl}/v1/defaults`);
    assert.equal(dRes.status, 200);
    const dJson = (await dRes.json()) as { default_target_models: { openai: string[] } };
    assert.deepEqual(dJson.default_target_models.openai, ['gpt-6.3-astra']);

    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /Artex Probe Service/);
    assert.match(uiHtml, /使用说明与参数手册/);
    // No tokens configured -> API Token input must stay hidden
    assert.equal(uiHtml.includes('id="apiToken"'), false);

    const pRes = await fetch(`${baseUrl}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: [
          '# comment line ignored',
          'sk-' + 'proj-RealKey9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3zA5bC7dE',
          'sk-ant-' + 'api03-RealAnt7mP4qR8sT2uV6wX0yZ3aB5cD9eF1gH4jK6lM8nP',
          'sk-' + 'proj-example-placeholder-fake-key-1234567890',
        ].join('\n'),
      }),
    });
    assert.equal(pRes.status, 200);
    const pJson = (await pRes.json()) as {
      ok: boolean;
      counts: Record<string, number>;
      results: Array<{
        index: number;
        tier: string;
        sub_provider: string;
        summary: string;
        rate_limit_tpm?: number;
        models_sample?: string[];
      }>;
    };
    assert.equal(pJson.ok, true);
    assert.equal(pJson.counts.paid, 2);
    assert.equal(pJson.counts.mock, 1);
    assert.equal(pJson.results[0].tier, 'paid');
    assert.match(pJson.results[0].summary, /顶级.*gpt-6\.3-astra/);
    assert.equal(pJson.results[0].rate_limit_tpm, 30_000_000);
    assert.equal(pJson.results[1].tier, 'paid');
    assert.match(pJson.results[1].summary, /顶级.*claude-opus-5-5/);
    assert.equal(pJson.results[2].tier, 'mock');
    assert.deepEqual(seenProxyUrls, [null, null]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service enforces optional token auth, blocks loopback proxy when disabled, and forwards plain HTTP through custom proxy_url', async () => {
  const proxySeenHeaders: Array<{ auth?: string; affinity?: string; url?: string }> = [];
  const mockProxy = http.createServer((req, res) => {
    proxySeenHeaders.push({
      auth: String(req.headers['proxy-authorization'] || ''),
      affinity: String(req.headers['x-egress-affinity'] || ''),
      url: req.url,
    });
    if (req.url?.endsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-6-luna' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '1' } }] }));
  });
  await new Promise<void>((r) => mockProxy.listen(0, '127.0.0.1', r));
  const proxyAddr = mockProxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== 'string');

  // 1. Auth token + loopback proxy blocked
  const strict = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    tokens: ['secret-tok-1'],
    allowLoopbackProxy: false,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
  });
  await new Promise<void>((r) => strict.server.listen(0, '127.0.0.1', r));
  const sAddr = strict.server.address();
  assert.ok(sAddr && typeof sAddr !== 'string');
  const sBase = `http://127.0.0.1:${sAddr.port}`;

  // 2. Proxy forwarding test
  const proxied = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    allowLoopbackProxy: true,
    allowPrivateTargetsForTest: true,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
  });
  await new Promise<void>((r) => proxied.server.listen(0, '127.0.0.1', r));
  const pAddr = proxied.server.address();
  assert.ok(pAddr && typeof pAddr !== 'string');
  const pBase = `http://127.0.0.1:${pAddr.port}`;

  try {
    const publicUi = await (await fetch(`${pBase}/`)).text();
    assert.equal(publicUi.includes('id="authGate"'), false);

    const strictUi = await (await fetch(`${sBase}/`)).text();
    assert.equal(strictUi.includes('id="apiToken"'), true);
    assert.equal(strictUi.includes('id="authGate"'), true);
    assert.equal(strictUi.includes('id="rememberToken"'), true);
    assert.equal(strictUi.includes('id="logoutBtn"'), true);
    assert.equal(strictUi.includes('artex_probe_auth_v1'), true);

    const verifyUnauth = await fetch(`${sBase}/v1/auth/verify`, { method: 'POST' });
    assert.equal(verifyUnauth.status, 401);
    const verifyBad = await fetch(`${sBase}/v1/auth/verify`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(verifyBad.status, 401);
    const verifyGood = await fetch(`${sBase}/v1/auth/verify`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-tok-1' },
    });
    assert.equal(verifyGood.status, 200);
    assert.deepEqual(await verifyGood.json(), { ok: true, auth_required: true });

    const unauth = await fetch(`${sBase}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'sk-' + 'proj-RealKey9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3zA5bC7dE' }),
    });
    assert.equal(unauth.status, 401);

    const blockedProxy = await fetch(`${sBase}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-tok-1' },
      body: JSON.stringify({
        key: 'sk-' + 'proj-RealKey9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3zA5bC7dE',
        proxy_url: `http://127.0.0.1:${proxyAddr.port}`,
      }),
    });
    assert.equal(blockedProxy.status, 400);

    const okProxy = await fetch(`${pBase}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proxy_url: `http://fleet:bridgepass@127.0.0.1:${proxyAddr.port}`,
        items: [
          {
            id: 'relay-1',
            secret: 'relay|http://relay.local.test/v1|sk-RelayKey9aB2cD4eF6gH8jK0mN3pQ5',
            affinity_key: 'origin:relay.local.test',
          },
        ],
      }),
    });
    assert.equal(okProxy.status, 200);
    const okJson = (await okProxy.json()) as {
      ok: boolean;
      egress: string;
      results: Array<{ tier: string; sub_provider: string }>;
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.egress, 'custom_proxy');
    assert.equal(okJson.results[0].tier, 'paid');
    assert.ok(proxySeenHeaders.length >= 2);
    assert.equal(proxySeenHeaders[0].auth, `Basic ${Buffer.from('fleet:bridgepass').toString('base64')}`);
    assert.equal(proxySeenHeaders[0].affinity, 'origin:relay.local.test');
  } finally {
    await new Promise<void>((r) => strict.server.close(() => r()));
    await new Promise<void>((r) => proxied.server.close(() => r()));
    await new Promise<void>((r) => mockProxy.close(() => r()));
  }
});

test('probe-service preserves ENOTFOUND from X-Proxy-Error-Code header and marks dead Azure endpoint invalid', async () => {
  const errProxy = http.createServer((req, res) => {
    res.writeHead(502, { 'X-Proxy-Error-Code': 'ENOTFOUND' });
    res.end('getaddrinfo ENOTFOUND');
  });
  errProxy.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nX-Proxy-Error-Code: ENOTFOUND\r\n\r\n');
    socket.destroy();
  });
  await new Promise<void>((r) => errProxy.listen(0, '127.0.0.1', r));
  const errProxyAddr = errProxy.address();
  assert.ok(errProxyAddr && typeof errProxyAddr !== 'string');

  const svc = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    allowLoopbackProxy: true,
    allowPrivateTargetsForTest: true,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
  });
  await new Promise<void>((r) => svc.server.listen(0, '127.0.0.1', r));
  const sAddr = svc.server.address();
  assert.ok(sAddr && typeof sAddr !== 'string');
  const sBase = `http://127.0.0.1:${sAddr.port}`;

  try {
    const res = await fetch(`${sBase}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proxy_url: `http://127.0.0.1:${errProxyAddr.port}`,
        items: [
          {
            id: 'dead-az',
            kind: 'azure_openai_key',
            provider_group: 'azure',
            secret: `https://artex-dead-check.cognitiveservices.azure.com|${crypto.createHash('md5').update('probe-dead-az-test-seed').digest('hex')}|2025-04-01`,
          },
          {
            id: 'dead-plain-http',
            kind: 'relay_api_key',
            provider_group: 'relay',
            secret: 'relay|http://dead-relay-check.invalid/v1|sk-DeadRelay9aB2cD4eF6gH8jK0mN3pQ5',
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      results: Array<{ id?: string; tier: string; summary: string }>;
    };
    assert.equal(json.results[0].tier, 'invalid');
    assert.match(json.results[0].summary, /域名不存在/);
    assert.equal(json.results[1].tier, 'invalid');
    assert.match(json.results[1].summary, /DNS无效/);
  } finally {
    await new Promise<void>((r) => svc.server.close(() => r()));
    await new Promise<void>((r) => errProxy.close(() => r()));
  }
});

test('isLoopbackRemoteAddress distinguishes loopback callers from public IPs', () => {
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::1'), true);
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('203.0.113.5'), false);
  assert.equal(isLoopbackRemoteAddress('::ffff:203.0.113.5'), false);
  assert.equal(isLoopbackRemoteAddress(undefined), false);
});

test('probe-service falls back from Vertex 403 to Google AI Studio (Gemini) for 53-char AQ.Ab8RN6 keys', async () => {
  const aqAiStudioKey = `AQ.Ab8RN6${'M9n8B7v6C5x4Z3a2S1d0F9g8H7j6K5l4P3o2I1u0Y9t8'}`;
  const svc = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url.includes('aiplatform.googleapis.com')) {
        return {
          status: 403,
          headers: {},
          body: JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }),
        };
      }
      if (req.url.includes('generativelanguage.googleapis.com/v1beta/models?')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }),
        };
      }
      if (req.url.includes('generativelanguage.googleapis.com/v1beta/models/') && req.url.includes(':generateContent')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
        };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  });
  await new Promise<void>((r) => svc.server.listen(0, '127.0.0.1', r));
  const addr = svc.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: [aqAiStudioKey] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      results: Array<{ tier: string; sub_provider: string; summary: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.results.length, 1);
    assert.equal(json.results[0].tier, 'low_tier');
    assert.equal(json.results[0].sub_provider, 'Gemini');
  } finally {
    await new Promise<void>((r) => svc.server.close(() => r()));
  }
});

test('probe-service probes sk-ant-oat01 OAuth tokens using Bearer + anthropic-beta without x-api-key', async () => {
  const oatKey = 'sk-ant-' + 'oat01-ProbeServiceOAuthTokenK7m9P2q4R6t8V0w2X4y6Z8a1B3c5D7e9F1g3H5j7L9n1';
  const svc = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      assert.equal(req.headers?.['x-api-key'], undefined);
      assert.equal(req.headers?.Authorization, `Bearer ${oatKey}`);
      assert.equal(req.headers?.['anthropic-beta'], 'oauth-2025-04-20');
      if (req.url.endsWith('/v1/models')) {
        return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }) };
      }
      if (req.url.endsWith('/v1/messages')) {
        return { status: 200, headers: {}, body: JSON.stringify({ id: 'msg_ps_oat', content: [{ text: '1' }] }) };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  });
  await new Promise<void>((r) => svc.server.listen(0, '127.0.0.1', r));
  const addr = svc.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: [oatKey] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      results: Array<{ tier: string; sub_provider: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.results.length, 1);
    assert.equal(json.results[0].tier, 'paid');
    assert.equal(json.results[0].sub_provider, 'Anthropic');
  } finally {
    await new Promise<void>((r) => svc.server.close(() => r()));
  }
});

test('probe-service UI parses responses safely via res.text() and prioritizes gemini-3.5-flash-lite before 3.8-flash', async () => {
  const postedModels: string[] = [];
  const gemFastKey = 'AI' + 'zaSyD4k8M2p6R0v3X7z9B1c5F8h2J4l6N9q1S3u';
  const svc = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url.includes('/v1beta/models?')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash' },
              { name: 'models/gemini-3.5-flash-lite' },
              { name: 'models/gemini-3.8-flash' },
              { name: 'models/gemini-4-neon' },
            ],
          }),
        };
      }
      const m = /\/models\/([^:]+):generateContent/.exec(req.url);
      if (m) postedModels.push(decodeURIComponent(m[1]));
      if (m?.[1] === 'gemini-4-neon') {
        return {
          status: 429,
          headers: {},
          body: JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota' } }),
        };
      }
      if (m?.[1] === 'gemini-3.5-flash-lite') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
        };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  });
  await new Promise<void>((r) => svc.server.listen(0, '127.0.0.1', r));
  const addr = svc.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const uiRes = await fetch(`${base}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(!html.includes('const data = await res.json();'), 'UI must not call bare res.json()');
    assert.ok(html.includes('const rawBody = await res.text();'));
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'Expected inline <script> block in UI HTML');
    // Compiles inline browser script to verify zero template escaping syntax bugs
    new Function(scriptMatch[1]);

    const probeRes = await fetch(`${base}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: [gemFastKey] }),
    });
    assert.equal(probeRes.status, 200);
    const json = (await probeRes.json()) as {
      ok: boolean;
      results: Array<{ tier: string; summary: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.results[0].tier, 'low_tier');
    assert.match(json.results[0].summary, /gemini-3\.5-flash-lit/);
    assert.deepEqual(postedModels, ['gemini-4-neon', 'gemini-3.5-flash-lite']);
  } finally {
    await new Promise<void>((r) => svc.server.close(() => r()));
  }
});

test('probe-service configures proxy-friendly keep-alive + Content-Length and blocks loopback proxy_url behind reverse proxy headers', async () => {
  assert.equal(isDirectLoopbackCaller({ headers: {}, socket: { remoteAddress: '127.0.0.1' } as never }), true);
  assert.equal(isDirectLoopbackCaller({ headers: {}, socket: { remoteAddress: '::ffff:127.0.0.1' } as never }), true);
  assert.equal(
    isDirectLoopbackCaller({
      headers: { 'x-forwarded-for': '203.0.113.9' },
      socket: { remoteAddress: '127.0.0.1' } as never,
    }),
    false,
  );
  assert.equal(
    isDirectLoopbackCaller({
      headers: { 'x-real-ip': '203.0.113.9' },
      socket: { remoteAddress: '::ffff:127.0.0.1' } as never,
    }),
    false,
  );
  assert.equal(
    isDirectLoopbackCaller({
      headers: { forwarded: 'for=203.0.113.9' },
      socket: { remoteAddress: '127.0.0.1' } as never,
    }),
    false,
  );

  const svc = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    allowLoopbackProxy: true,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async () => ({ status: 401, headers: {}, body: '{}' }),
  });
  assert.ok(svc.server.keepAliveTimeout >= 60_000, 'keepAliveTimeout must be >= 60s');
  assert.ok(svc.server.headersTimeout > svc.server.keepAliveTimeout, 'headersTimeout must exceed keepAliveTimeout');

  await new Promise<void>((r) => svc.server.listen(0, '127.0.0.1', r));
  const addr = svc.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const uiRes = await fetch(`${base}/`);
    assert.equal(uiRes.status, 200);
    assert.ok(/^\d+$/.test(uiRes.headers.get('content-length') || ''), 'GET / must have numeric Content-Length');
    assert.notEqual(uiRes.headers.get('transfer-encoding'), 'chunked');

    const healthRes = await fetch(`${base}/v1/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(/^\d+$/.test(healthRes.headers.get('content-length') || ''), 'GET /v1/health must have numeric Content-Length');
    assert.notEqual(healthRes.headers.get('transfer-encoding'), 'chunked');

    const forwardedLoopbackRes = await fetch(`${base}/v1/probe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.9',
      },
      body: JSON.stringify({
        keys: ['sk-' + 'proj-ProxiedLoopbackCheck9A8b7C6d5E4f3G2h1J0k9L8m7N6p'],
        proxy_url: 'http://127.0.0.1:18080',
      }),
    });
    assert.equal(forwardedLoopbackRes.status, 400);
    assert.ok(/^\d+$/.test(forwardedLoopbackRes.headers.get('content-length') || ''));
    const fwdJson = (await forwardedLoopbackRes.json()) as { error?: string };
    assert.match(fwdJson.error || '', /禁止使用本机回环 proxy_url/);
  } finally {
    await new Promise<void>((r) => svc.server.close(() => r()));
  }
});

test('probe-service classifies third-party relay 403 quota/disabled/WAF, 503 no-channel step-down, and 405/404 non-chat endpoints', async () => {
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url === 'https://quota403.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://quota403.relay.net/v1/chat/completions') {
        return mockResp(403, { error: { code: 'insufficient_user_quota', type: 'new_api_error', message: '用户额度不足, 剩余额度: $0.000000' } });
      }
      if (req.url === 'https://step503.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-4o' }] });
      }
      if (req.url === 'https://step503.relay.net/v1/chat/completions') {
        const parsed = JSON.parse(req.body || '{}') as { model?: string };
        if (parsed.model === 'gpt-6.3-astra') {
          return mockResp(503, { error: { code: 'model_not_found', message: 'No available channel for model gpt-6.3-astra under group default' } });
        }
        return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
      }
      if (req.url === 'https://dead503.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://dead503.relay.net/v1/chat/completions') {
        return mockResp(503, { error: { code: 'model_not_found', message: 'No available channel for model gpt-4o under group default' } });
      }
      if (req.url === 'https://method405.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://method405.relay.net/v1/chat/completions') {
        return mockResp(405, { detail: 'Method Not Allowed' });
      }
      if (req.url === 'https://waf403.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://waf403.relay.net/v1/chat/completions') {
        return mockResp(403, '<!DOCTYPE html><html><title>Just a moment...</title><body>Cloudflare</body></html>');
      }
      if (req.url === 'https://disabled403.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://disabled403.relay.net/v1/chat/completions') {
        return mockResp(403, { error: { message: '当前令牌已禁用' } });
      }
      if (req.url === 'https://notfound404.relay.net/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4o' }] });
      }
      if (req.url === 'https://notfound404.relay.net/v1/chat/completions') {
        return mockResp(404, { detail: 'Not Found' });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_models: { openai: ['gpt-6.3-astra'] },
        items: [
          { kind: 'relay_api_key', secret: 'relay|https://quota403.relay.net/v1|sk-8Kp3mN9qR2vT5xW7zA1cD4fG6hJ0kL2pQ5sT8uV' },
          { kind: 'relay_api_key', secret: 'relay|https://step503.relay.net/v1|sk-9Lq4nP0sU3wX6yZ8bB2eF5gH7jK1mN3rS6vW9xY' },
          { kind: 'relay_api_key', secret: 'relay|https://dead503.relay.net/v1|sk-7Jm2lK8pQ1tV4wY6zC9dF3gH5jM8nP0rT4vX7yZ' },
          { kind: 'relay_api_key', secret: 'relay|https://method405.relay.net/v1|sk-6Hk1jG7nM0sR3uW5yA8bE2fH4jL7pQ9sU3wZ6xB' },
          { kind: 'relay_api_key', secret: 'relay|https://waf403.relay.net/v1|sk-5Gj0hF6mL9rQ2tV4xZ7aD1eG3hK6nP8rT2vY5wA' },
          { kind: 'relay_api_key', secret: 'relay|https://disabled403.relay.net/v1|sk-4Fi9gE5kK8qP1sU3wY6zC0dF2gJ5mN7qS1uX4vZ' },
          { kind: 'relay_api_key', secret: 'relay|https://notfound404.relay.net/v1|sk-3Eh8fD4jJ7pN0rT2vX5yB9cE1fH4lM6pR0tW3uY' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { results: Array<{ tier: string; summary: string }> };
    assert.equal(body.results[0].tier, 'free');
    assert.match(body.results[0].summary, /零余额|欠费/);
    assert.equal(body.results[1].tier, 'paid');
    assert.equal(body.results[2].tier, 'invalid');
    assert.match(body.results[2].summary, /503无可用渠道/);
    assert.equal(body.results[3].tier, 'invalid');
    assert.match(body.results[3].summary, /405非标准对话接口/);
    assert.equal(body.results[4].tier, 'unverified');
    assert.equal(body.results[5].tier, 'invalid');
    assert.equal(body.results[6].tier, 'invalid');
    assert.match(body.results[6].summary, /404无对话接口/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service classifies Anthropic HTTP 400 disabled org as invalid and public relay ECONNREFUSED as invalid while keeping official ECONNREFUSED unverified', async () => {
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url === 'https://api.anthropic.com/v1/models') {
        return mockResp(400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'This organization has been disabled. An organization cannot use the API once disabled.' },
        });
      }
      if (req.url === 'https://refused-relay.net:8443/v1/models') {
        const err = new Error('connect ECONNREFUSED 203.0.113.55:8443') as NodeJS.ErrnoException;
        err.code = 'ECONNREFUSED';
        throw err;
      }
      if (req.url === 'https://api.openai.com/v1/models') {
        const err = new Error('connect ECONNREFUSED api.openai.com:443') as NodeJS.ErrnoException;
        err.code = 'ECONNREFUSED';
        throw err;
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { kind: 'anthropic_key', secret: 'sk-ant-' + 'api03-5fzX5bz8zWm-A5uxg9RRdG5B4JRYY3H2FRn6YNxgv37Uc4eRqsPUGvOqSYqVs3ppPpA4WtPZaXFzxGvxtXDV8w-h-NrOwAA' },
          { kind: 'relay_api_key', secret: 'relay|https://refused-relay.net:8443/v1|sk-8Kp3mN9qR2vT5xW7zA1cD4fG6hJ0kL2pQ5sT8uV' },
          { kind: 'openai_key', secret: 'sk-' + 'proj-RealKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t1U' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { results: Array<{ probed: boolean; tier: string; summary: string }> };
    assert.equal(body.results[0].probed, true);
    assert.equal(body.results[0].tier, 'invalid');
    assert.match(body.results[0].summary, /组织\/Key已停用/);
    assert.equal(body.results[1].probed, true);
    assert.equal(body.results[1].tier, 'invalid');
    assert.equal(body.results[1].summary, '实测端口拒绝连接(已下线)');
    assert.equal(body.results[2].probed, false);
    assert.equal(body.results[2].tier, 'unverified');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service enforces strict 2155077 flagship gate (step-down -> free, Gemini 4h -> free, OpenRouter 402 early-stop)', async () => {
  let orChatCalls = 0;
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      // 1. OpenAI: gpt-6.3-astra 404, gpt-4.1 200 -> stepped down -> 'free'
      if (req.url === 'https://api.openai.com/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-4.1' }, { id: 'gpt-4o-mini' }] });
      }
      if (req.url === 'https://api.openai.com/v1/chat/completions') {
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        if (m === 'gpt-4.1' || m === 'gpt-4o-mini') {
          return mockResp(200, { model: m, choices: [{ message: { content: '1' } }] });
        }
        return mockResp(404, { error: { message: 'model_not_found' } });
      }
      // 2. Gemini: only gemini-4-hydrogen (free 4h) -> 'free'
      if (req.url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
        return mockResp(200, { models: [{ name: 'models/gemini-4-hydrogen' }, { name: 'models/gemini-3.5-flash' }] });
      }
      if (req.url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
        if (req.url.includes('gemini-4-hydrogen') || req.url.includes('gemini-3.5-flash')) {
          return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
        }
        return mockResp(404, { error: { code: 404, message: 'not found' } });
      }
      // 3. OpenRouter: 402 on first target -> must early-stop after 1 chat call and return 'free'
      if (req.url.endsWith('/api/v1/auth/key')) {
        return mockResp(200, { data: { is_free_tier: false, usage: 1 } });
      }
      if (req.url.endsWith('/api/v1/credits')) {
        return mockResp(200, { data: { total_credits: 10, total_usage: 1 } });
      }
      if (req.url === 'https://openrouter.ai/api/v1/chat/completions') {
        orChatCalls += 1;
        return mockResp(402, { error: { message: 'Insufficient credits' } });
      }
      return mockResp(404, { error: `unexpected ${req.url}` });
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const dRes = await fetch(`${base}/v1/defaults`);
    const dJson = (await dRes.json()) as { default_target_models: Record<string, string[]> };
    assert.deepEqual(dJson.default_target_models.aws_bedrock, ['openai.gpt-6.2-astra']);
    assert.deepEqual(dJson.default_target_models.aws_claude, [
      'anthropic.claude-opus-5-5',
      'anthropic.claude-sonnet-5-5',
      'anthropic.claude-opus-4-8',
      'anthropic.claude-opus-4-7',
      'anthropic.claude-opus-4-6',
      'anthropic.claude-sonnet-4-6',
      'anthropic.claude-opus-4-5',
      'anthropic.claude-haiku-5-5',
    ]);
    assert.deepEqual(dJson.default_target_models.openrouter, [
      'openai/gpt-6.3-astra',
      'google/gemini-4-neon',
      'anthropic/claude-opus-5-5',
    ]);

    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { kind: 'openai_key', secret: 'sk-' + 'proj-StepDownOnly41Key9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r' },
          { kind: 'gemini_key', secret: 'AI' + 'zaSyStrictGemFreeTier4h9876543210abcd' },
          { kind: 'openrouter_key', secret: 'sk-or-' + 'v1-9f3c7e2b5a8d1f4c6e9b2a5d8c1f4e7b0a3d6c9f2e5b8a1d4c7f0e3b6a9d2c5f' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      counts: Record<string, number>;
      results: Array<{ tier: string; summary: string }>;
    };
    assert.equal(body.results[0].tier, 'low_tier');
    assert.match(body.results[0].summary, /仅低阶可用/);
    assert.equal(body.results[1].tier, 'low_tier');
    assert.equal(body.results[2].tier, 'free');
    assert.equal(body.counts.low_tier, 2);
    assert.equal(body.counts.free, 1);
    assert.equal(orChatCalls, 1, 'OpenRouter 402 must early-stop after 1 chat completion attempt');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service isolates sk-kimi- from poisoned URLs, falls back to moonshot.cn, and emits clean official host labels', async () => {
  const seenUrls: string[] = [];
  const kimiCodingKey = 'sk-' + 'kimi-2o4kCCValidCodingKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r';
  const moonshotFallbackKey = 'sk-' + 'kimi-CnFallbackKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t1U';
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      seenUrls.push(`${req.method} ${req.url}`);
      if (req.url === 'https://api.kimi.com/coding/v1/models') {
        if (req.headers?.Authorization === `Bearer ${kimiCodingKey}`) {
          return mockResp(200, { data: [{ id: 'kimi-for-coding' }] });
        }
        return mockResp(401, { error: { message: 'invalid_api_key' } });
      }
      if (req.url === 'https://api.kimi.com/coding/v1/chat/completions') {
        const body = JSON.parse(req.body || '{}') as { model?: string };
        assert.equal(body.model, 'kimi-for-coding');
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      }
      if (req.url === 'https://api.moonshot.cn/v1/models') {
        return mockResp(200, { data: [{ id: 'kimi-k3.1-pro-highspeed' }] });
      }
      if (req.url === 'https://api.moonshot.cn/v1/chat/completions') {
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      }
      if (
        req.url === 'https://api.mistral.ai/v1/models' ||
        req.url === 'https://codestral.mistral.ai/v1/models' ||
        req.url === 'https://api.minimax.io/v1/models'
      ) {
        return mockResp(200, { data: [{ id: 'probe-model-1' }] });
      }
      if (
        req.url === 'https://api.mistral.ai/v1/chat/completions' ||
        req.url === 'https://codestral.mistral.ai/v1/chat/completions' ||
        req.url === 'https://api.minimax.io/v1/chat/completions'
      ) {
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      }
      return mockResp(404, { error: `unexpected ${req.url}` });
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            kind: 'moonshot_key',
            provider_group: 'moonshot',
            secret: kimiCodingKey,
            existing_base_url: 'https://s3.gra.io.cloud.ovh.net/v1',
            context_snippet: 'MINIO_ENDPOINT=https://s3.gra.io.cloud.ovh.net/v1',
          },
          {
            secret: moonshotFallbackKey,
            existing_base_url: 'https://s3.gra.io.cloud.ovh.net/v1',
          },
          {
            kind: 'relay_api_key',
            secret: 'relay|https://api.mistral.ai/v1|mistral_api_key_9A8b7C6d5E4f3G2h1J0k',
          },
          {
            kind: 'relay_api_key',
            secret: 'relay|https://codestral.mistral.ai/v1|codestral_key_9A8b7C6d5E4f3G2h1J0k',
          },
          {
            kind: 'relay_api_key',
            secret: 'relay|https://api.minimax.io/v1|sk-api-minimax9A8b7C6d5E4f3G2h1J0k',
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      results: Array<{ tier: string; sub_provider: string; base_url: string }>;
    };
    assert.equal(body.results[0].tier, 'paid');
    assert.equal(body.results[0].sub_provider, 'Moonshot');
    assert.equal(body.results[0].base_url, 'https://api.kimi.com/coding/v1');
    assert.equal(body.results[1].tier, 'paid');
    assert.equal(body.results[1].sub_provider, 'Moonshot');
    assert.equal(body.results[1].base_url, 'https://api.moonshot.cn/v1');
    assert.equal(body.results[2].sub_provider, 'Mistral');
    assert.equal(body.results[3].sub_provider, 'Mistral');
    assert.equal(body.results[4].sub_provider, 'MiniMax');
    assert.equal(seenUrls.some((u) => u.includes('s3.gra.io.cloud.ovh.net')), false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service syncs paired AKIA Bedrock probe + ASIA exclusion, cognitiveservices->services.ai Azure Claude fallback, dual companion_azure_claude, and Gemini deep_audit low-tier 3.8/4H', async () => {
  const azKey = crypto.createHash('md5').update('ps-sync-az-dual').digest('hex');
  const abskValid = `ABSK${Buffer.from('BedrockAPIKey-sync-user-at-123456789012:' + 'K'.repeat(40), 'utf8').toString('base64')}`;
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      // 1. AWS STS + Bedrock (paired AKIA SigV4 & ABSK)
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.startsWith('https://bedrock.us-east-1.amazonaws.com/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-opus-5-5-v1:0' }] });
      }
      if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com/model/') && req.url.endsWith('/converse')) {
        return mockResp(200, { output: { message: { content: [{ text: '1' }] } } });
      }
      if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com/model/') && req.url.endsWith('/count-tokens')) {
        return mockResp(200, { inputTokens: 1 });
      }
      // 2. Dual Foundry key: OpenAI paid + Claude companion on .services.ai.azure.com
      if (req.url === 'https://dual-ps.openai.azure.com/openai/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }, { id: 'claude-fable-5-2' }] });
      }
      if (req.url === 'https://dual-ps.openai.azure.com/openai/v1/chat/completions') {
        return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
      }
      if (req.url === 'https://dual-ps.services.ai.azure.com/anthropic/v1/messages') {
        return mockResp(200, { id: 'msg_ps_dual', type: 'message', model: 'claude-fable-5-2', content: [{ type: 'text', text: 'ok' }] });
      }
      // 3. Cognitiveservices -> services.ai alias fallback for Azure Claude
      if (req.url.startsWith('https://alias-ps.cognitiveservices.azure.com/openai/')) {
        return mockResp(404, { error: { message: 'NotFound' } });
      }
      if (req.url === 'https://alias-ps.cognitiveservices.azure.com/anthropic/v1/messages') {
        return mockResp(404, { error: { message: 'NotFound' } });
      }
      if (req.url === 'https://alias-ps.services.ai.azure.com/anthropic/v1/messages') {
        return mockResp(200, { id: 'msg_ps_alias', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'ok' }] });
      }
      // 4. Gemini deep_audit low-tier 3.8-flash + 4H
      if (req.url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
        return mockResp(200, {
          models: [
            { name: 'models/gemini-3.5-flash-lite' },
            { name: 'models/gemini-3.8-flash' },
            { name: 'models/gemini-4-hydrogen' },
          ],
        });
      }
      if (req.url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
        if (req.url.includes('gemini-4-neon')) {
          return mockResp(404, { error: { message: 'not found' } });
        }
        return mockResp(200, { candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
      }
      return mockResp(404, { error: `unexpected ${req.url}` });
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deep_audit: true,
        items: [
          { secret: 'AK' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9RealKey9|us-east-1' },
          { kind: 'aws_bedrock_key', provider_group: 'aws', secret: `${abskValid}|us-east-1` },
          { kind: 'azure_openai_key', provider_group: 'azure', secret: `https://dual-ps.openai.azure.com/openai/v1|${azKey}|v1` },
          { kind: 'azure_openai_key', provider_group: 'azure', secret: `https://alias-ps.cognitiveservices.azure.com|${azKey}|x-api-key` },
          { secret: 'AI' + 'zaSyDeepAuditGeminiLowTier9876543210abc' },
          { secret: 'AS' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9RealKey9|us-east-1|sessTok' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      results: Array<{
        detected_kind: string;
        probed: boolean;
        tier: string;
        sub_provider: string;
        base_url: string;
        summary: string;
        companion_azure_claude?: { tier: string; base_url: string; summary: string };
      }>;
    };

    // Index 0: Paired long-term AKIA|SK probes live via Bedrock SigV4
    assert.equal(body.results[0].probed, true);
    assert.equal(body.results[0].tier, 'paid');
    assert.match(body.results[0].summary, /·含CT/);

    // Index 1: ABSK Bedrock still probes cleanly
    assert.equal(body.results[1].probed, true);
    assert.equal(body.results[1].tier, 'paid');

    // Index 2: Dual Foundry OpenAI returns companion_azure_claude
    assert.equal(body.results[2].tier, 'paid');
    assert.equal(body.results[2].sub_provider, 'Azure OpenAI');
    assert.ok(body.results[2].companion_azure_claude);
    assert.equal(body.results[2].companion_azure_claude.tier, 'paid');
    assert.equal(
      body.results[2].companion_azure_claude.base_url,
      'https://dual-ps.services.ai.azure.com/anthropic/v1/messages',
    );

    // Index 3: cognitiveservices alias falls back to services.ai.azure.com/anthropic
    assert.equal(body.results[3].tier, 'paid');
    assert.equal(body.results[3].sub_provider, 'Azure Claude');
    assert.equal(body.results[3].base_url, 'https://alias-ps.services.ai.azure.com/anthropic/v1/messages');

    // Index 4: Gemini deep_audit low_tier 3.8+4H parity
    assert.equal(body.results[4].tier, 'low_tier');
    assert.match(body.results[4].summary, /3\.8-flash\+4H/);

    // Index 5: Temporary ASIA stays excluded
    assert.equal(body.results[5].probed, false);
    assert.equal(body.results[5].tier, 'unverified');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service guards against Azure catalog flood, parallelizes Phase 2 companion, and fails fast', async () => {
  const azKey = crypto.createHash('md5').update('ps-hardening-az').digest('hex');
  const floodReqs: Array<{ model: string; hasApiKey: boolean }> = [];
  let apiNsCalls = 0;
  const catalogData = [
    { id: 'gpt-6.3-astra' },
    ...Array.from({ length: 55 }, (_, i) => ({ id: `claude-catalog-${i}` })),
  ];

  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url === 'https://flood-ps.openai.azure.com/openai/v1/models') {
        return mockResp(200, { data: catalogData });
      }
      if (req.url === 'https://flood-ps.openai.azure.com/openai/v1/chat/completions') {
        return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
      }
      if (req.url === 'https://flood-ps.services.ai.azure.com/anthropic/v1/messages') {
        const b = JSON.parse(req.body || '{}') as { model?: string };
        floodReqs.push({ model: b.model || '', hasApiKey: Boolean(req.headers?.['api-key']) });
        if (b.model === 'claude-sonnet-4-6') {
          return mockResp(200, {
            id: 'msg_ps_p2',
            type: 'message',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ok' }],
          });
        }
        return mockResp(404, {
          error: { type: 'not_found_error', code: 'DeploymentNotFound', message: 'The API deployment does not exist' },
        });
      }
      if (req.url === 'https://apins-ps.openai.azure.com/openai/v1/models') {
        return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }] });
      }
      if (req.url === 'https://apins-ps.openai.azure.com/openai/v1/chat/completions') {
        return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
      }
      if (req.url === 'https://apins-ps.services.ai.azure.com/anthropic/v1/messages') {
        apiNsCalls++;
        return mockResp(404, { error: { code: 'api_not_supported', message: 'Requested API is currently not supported' } });
      }
      return mockResp(404, {});
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_models: {
          azure_openai: ['gpt-6.3-astra'],
          azure_claude: ['claude-opus-4-6', 'claude-sonnet-4-6'],
        },
        items: [
          { kind: 'azure_openai_key', provider_group: 'azure', secret: `https://flood-ps.openai.azure.com/openai/v1|${azKey}|v1` },
          { kind: 'azure_openai_key', provider_group: 'azure', secret: `https://apins-ps.openai.azure.com/openai/v1|${azKey}|v1` },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      results: Array<{ tier: string; companion_azure_claude?: { tier: string; models_sample?: string[] } }>;
    };
    assert.equal(body.results[0].tier, 'paid');
    assert.equal(body.results[0].companion_azure_claude?.tier, 'paid');
    assert.ok(body.results[0].companion_azure_claude?.models_sample?.includes('claude-sonnet-4-6'));
    assert.equal(floodReqs[0]?.model, 'claude-opus-4-6');
    assert.equal(floodReqs.some((r) => r.model.startsWith('claude-catalog-')), false);
    assert.equal(floodReqs.some((r) => r.hasApiKey), false);
    assert.equal(body.results[1].tier, 'paid');
    assert.equal(body.results[1].companion_azure_claude, undefined);
    assert.equal(apiNsCalls, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service supports xAI (xai-...) auto-detection, defaults, grok-4.7 chat + grok-imagine-video catalog', async () => {
  const xaiKey = `xai-${crypto.createHash('sha256').update('probe-service-xai-01').digest('hex').slice(0, 48)}`;
  const chatModels: string[] = [];
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    httpRequestFactory: () => async (req) => {
      if (req.url === 'https://api.x.ai/v1/api-key') {
        return { status: 200, headers: {}, body: JSON.stringify({ api_key_id: 'ak_ps', api_key_blocked: false }) };
      }
      if (req.url === 'https://api.x.ai/v1/models') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ data: [{ id: 'grok-4.7' }, { id: 'grok-4.5' }, { id: 'grok-imagine-video' }] }),
        };
      }
      if (req.url === 'https://api.x.ai/v1/chat/completions') {
        const body = JSON.parse(req.body || '{}') as { model?: string };
        chatModels.push(String(body.model || ''));
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const defRes = await fetch(`${base}/v1/defaults`);
    const defJson = (await defRes.json()) as {
      default_target_models: Record<string, string[]>;
      supported_providers: string[];
    };
    assert.deepEqual(defJson.default_target_models.xai, ['grok-4.7', 'grok-4.5', 'grok-imagine-video']);
    assert.ok(defJson.supported_providers.includes('xai'));

    const probeRes = await fetch(`${base}/v1/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: [xaiKey] }),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as {
      results: Array<{ tier: string; sub_provider: string; summary: string; models_sample?: string[] }>;
    };
    assert.equal(probeJson.results[0].tier, 'paid');
    assert.equal(probeJson.results[0].sub_provider, 'xAI');
    assert.deepEqual(chatModels, ['grok-4.7']);
    assert.ok(probeJson.results[0].summary.includes('grok-4.7'));
    assert.ok(probeJson.results[0].summary.includes('+视频'));
    assert.ok(probeJson.results[0].models_sample?.includes('grok-imagine-video'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('probe-service sendProbeHttpRequest settles on mid-body TCP drop and batch workers enforce perItemTimeoutMs', async () => {
  // 1. Mid-body TCP drop after 200 chunked headers must reject immediately
  const dropSrv = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ntest\r\n');
      setTimeout(() => sock.destroy(), 20);
    });
  });
  await new Promise<void>((r) => dropSrv.listen(0, '127.0.0.1', r));
  const dropAddr = dropSrv.address();
  assert.ok(dropAddr && typeof dropAddr !== 'string');

  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        sendProbeHttpRequest({
          url: `http://127.0.0.1:${dropAddr.port}/v1/models`,
          method: 'GET',
          timeoutMs: 3_000,
        }),
      /aborted|closed|reset|ECONNRESET|socket hang up/i,
    );
    assert.ok(Date.now() - t0 < 1_500);
  } finally {
    await new Promise<void>((r) => dropSrv.close(() => r()));
  }

  // 2. Never-resolving HTTP probe must NOT deadlock /v1/probe/batch workers or same-origin queue
  const { server } = createProbeServer({
    host: '127.0.0.1',
    port: 0,
    quiet: true,
    sameOriginJitterRangeMs: [0, 0],
    perItemTimeoutMs: 160,
    httpRequestFactory: () => async (req) => {
      const auth = String(req.headers?.Authorization || '');
      if (auth.includes('sk-hung-')) {
        return await new Promise<ProbeHttpResponse>(() => {});
      }
      if (req.url.endsWith('/models')) {
        return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }] });
      }
      return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/probe/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        concurrency: 2,
        items: [
          { secret: 'sk-' + 'proj-sk-hung-a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6' },
          { secret: 'sk-' + 'proj-sk-hung-b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7' },
          { secret: 'sk-' + 'proj-livekey-z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6k5J4' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.ok(Date.now() - t0 < 2_500, 'batch must complete promptly without hanging');
    const body = (await res.json()) as { results: Array<{ tier: string; error?: string }> };
    assert.equal(body.results.length, 3);
    assert.equal(body.results[0].tier, 'unverified');
    assert.match(body.results[0].error || '', /timeout/i);
    assert.equal(body.results[1].tier, 'unverified');
    assert.equal(body.results[2].tier, 'paid');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

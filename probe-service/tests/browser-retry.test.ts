import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { navigationWorker } from '../src/browser-retry.js';

const origin = 'https://example.test:9443';
function setup(outcomes: (number | Error | Response)[]) {
  const delays: number[] = [];
  let calls = 0;
  let listener!: (event: unknown) => void;
  const read = runInNewContext(navigationWorker + '\nfetchRead', {
    self: {
      location: { origin },
      addEventListener: (type: string, fn: typeof listener) => {
        assert.equal(type, 'fetch');
        listener = fn;
      },
    },
    URL, AbortController, clearTimeout,
    setTimeout(fn: () => void, ms: number) {
      if (ms < 10000) { delays.push(ms); fn(); }
    },
    async fetch() {
      const result = outcomes[calls++];
      if (result instanceof Error) throw result;
      if (result instanceof Response) return result;
      return new Response('page', { status: result });
    },
  }) as (request: Request) => Promise<Response>;
  function navigate(url: string, method = 'GET', mode = 'navigate') {
    let result: Promise<Response> | undefined;
    listener({
      request: { url, method, mode, signal: new AbortController().signal },
      respondWith: (p: Promise<Response>) => { result = p; },
    });
    return result;
  }
  return { read, navigate, delays, calls: () => calls };
}

test('navigation retries a disconnect and a transient gateway failure with backoff', async () => {
  const t = setup([new TypeError('disconnected'), 502, 200]);
  const res = await t.navigate(origin + '/ui?open');
  assert.equal(await res?.text(), 'page');
  assert.deepEqual(t.delays, [500, 1500]);
  assert.equal(t.calls(), 3);
});

test('read retries a broken body, stops after three attempts and preserves final HTTP status', async () => {
  const broken = new Response(new ReadableStream({ start(c) { c.error(new Error('truncated')); } }));
  const t = setup([broken, 504, 503]);
  assert.equal((await t.read(new Request(origin))).status, 503);
  assert.equal(t.calls(), 3);
});

test('no retry on rejection, no interception of APIs, POST, other origins or subresources', async () => {
  const t = setup([401]);
  assert.equal((await t.read(new Request(origin))).status, 401);
  assert.equal(t.navigate(origin + '/v1/health'), undefined);
  assert.equal(t.navigate(origin + '/', 'POST'), undefined);
  assert.equal(t.navigate(origin + '/', 'GET', 'cors'), undefined);
  assert.equal(t.navigate('https://other.test/'), undefined);
  await assert.rejects(t.read(new Request(origin, { method: 'POST' })), /Only GET/);
  assert.equal(t.calls(), 1);
  assert.deepEqual(t.delays, []);
});

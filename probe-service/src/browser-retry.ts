// Embedded in both the page and the worker. Keep this function self-contained.
export async function fetchRead(request: Request, onRetry?: (attempt: number) => void): Promise<Response> {
  if (request.method !== 'GET') throw new TypeError('Only GET requests can be retried');
  const delays = [500, 1500];
  for (let i = 0; ; i++) {
    if (request.signal.aborted) throw request.signal.reason;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    request.signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 10000);
    try {
      const response = await fetch(request, { signal: controller.signal, cache: 'no-store' });
      if (i === delays.length || ![408, 502, 503, 504].includes(response.status)) {
        // These are small responses. Catch a broken body before returning the original.
        if (response.ok) await response.clone().arrayBuffer();
        return response;
      }
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (request.signal.aborted || i === delays.length) throw error;
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
    }
    onRetry?.(i + 1);
    await new Promise(resolve => setTimeout(resolve, delays[i]));
  }
}

export const navigationWorker = `
${fetchRead.toString()}
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !['/', '/ui'].includes(url.pathname)) return;
  event.respondWith(fetchRead(request));
});
`;

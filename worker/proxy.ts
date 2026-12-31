import { backendAuthPath, isSessionReadPath } from '../src/lib/auth-paths';
import { historicalModelRedirect } from './historical-models';
import { legacyBillingRedirect } from './legacy-billing';

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  BACKEND_ORIGIN: string;
  EDGE_SHARED_SECRET?: string;
}

export const UPSTREAM_TIMEOUT_MS = 125_000;
// A non-streaming image/audio cord may finish near the API's 150s deadline.
export const CHUTE_UPSTREAM_TIMEOUT_MS = 160_000;
/**
 * The length of a download that the backend streams without a Content-Length, because Cloud Run refuses one that states
 * more than 32 MiB.
 */
export const LENGTH_HEADER = 'x-chutes-download-length';

const hopByHopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

function gatewayError(status: 502 | 504): Response {
  return Response.json(
    { detail: status === 504 ? 'Backend request timed out' : 'Backend unavailable' },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}

function backendUrl(origin: string, incoming: URL): URL {
  const target = new URL(origin);
  const local = target.protocol === 'http:' && target.hostname === '127.0.0.1';
  if (
    (target.protocol !== 'https:' && !local) ||
    target.username ||
    target.password ||
    target.pathname !== '/' ||
    target.search ||
    target.hash
  ) {
    throw new Error('BACKEND_ORIGIN must be an HTTPS origin or the local API origin');
  }

  // Assigning the pathname cannot reinterpret a request path as another origin.
  target.pathname = backendAuthPath(incoming.pathname);
  target.search = incoming.search;
  return target;
}

/** The Workers runtime's own: it passes exactly this many bytes, and the answer it is the body of states them. */
declare const FixedLengthStream: new (length: number) => TransformStream<Uint8Array, Uint8Array>;

/**
 * The answer's body, held to the length that the backend stated in LENGTH_HEADER, which is taken from `headers`. When the
 * backend breaks a stream off, the runtime ends an answer of unknown length to the client as if it were whole. With a length
 * it states the Content-Length, and a client that gets less knows it. An answer without the header, without a body, or with an
 * encoded one, which the runtime decodes on the way, passes unchanged.
 */
function wholeOrBroken(method: string, body: ReadableStream<Uint8Array> | null, headers: Headers): ReadableStream<Uint8Array> | null {
  const length = headers.get(LENGTH_HEADER);
  headers.delete(LENGTH_HEADER);
  const encoded = (headers.get('content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity';
  if (!body || method === 'HEAD' || encoded || !/^[1-9][0-9]{0,14}$/.test(length ?? '')) return body;
  return body.pipeThrough(new FixedLengthStream(Number(length)));
}

function readRetryDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve(); }, milliseconds);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

/**
 * `upstreamTimeoutMs`: how long the backend may take to send its response headers, for this request. Unset, the
 * site's limits below apply; the chat Worker sets longer ones for its slow model routes (chat/worker/index.ts).
 */
export interface ProxyOptions { upstreamTimeoutMs?: number }

export async function handleRequest(
  request: Request,
  env: Env,
  fetchUpstream: typeof fetch = fetch,
  options: ProxyOptions = {},
): Promise<Response> {
  const incoming = new URL(request.url);
  const bookmarkRedirect = legacyBillingRedirect(request.method, incoming) ?? historicalModelRedirect(request.method, incoming);
  if (bookmarkRedirect) return bookmarkRedirect;
  // GET /api and /api/ (the legacy website's API-key settings address) redirect to the access settings.
  // Nested API paths and every mutation method go through the API proxy.
  if (['GET', 'HEAD'].includes(request.method) && ['/api', '/api/'].includes(incoming.pathname)) {
    return new Response(null, { status: 301, headers: { location: `/account/access/${incoming.search}`, 'x-robots-tag': 'noindex, nofollow' } });
  }
  if (incoming.pathname !== '/api' && !incoming.pathname.startsWith('/api/')) {
    return env.ASSETS.fetch(request);
  }

  const abort = new AbortController();
  let timedOut = false;
  const signal = AbortSignal.any([request.signal, abort.signal]);
  const timeout = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, options.upstreamTimeoutMs ?? (incoming.pathname === '/api/inference/chute' ? CHUTE_UPSTREAM_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS));

  try {
    const target = backendUrl(env.BACKEND_ORIGIN, incoming);
    const headers = new Headers(request.headers);
    // Connection can name additional headers that must stay on this connection.
    for (const name of (headers.get('connection') ?? '').split(',')) {
      if (name.trim()) headers.delete(name.trim());
    }
    for (const name of hopByHopHeaders) headers.delete(name);
    headers.delete('host');
    // Only the edge can establish origin access or a trusted client address.
    headers.delete('x-chutes-edge');
    headers.delete('x-chutes-client-ip');
    headers.delete('forwarded');
    headers.delete('x-forwarded-for');
    headers.delete('x-forwarded-host');
    headers.delete('x-forwarded-proto');
    if (env.EDGE_SHARED_SECRET) {
      headers.set('x-chutes-edge', env.EDGE_SHARED_SECRET);
      headers.set('x-chutes-client-ip', request.headers.get('cf-connecting-ip') ?? 'unknown');
    }
    headers.set('x-forwarded-host', incoming.host);
    headers.set('x-forwarded-proto', incoming.protocol.slice(0, -1));

    const forwarded = new Request(target, request);
    let upstream = await fetchUpstream(
      new Request(forwarded, { headers, redirect: 'manual', signal }),
    );
    let readRetries = 0;
    // Cloud Run can return an HTML platform 500 while retiring a revision.
    // Bound recovery to safe workspace/session reads. A submitted mutation is
    // reconciled by its durable operation ID and must never be replayed here.
    const recoverRead = request.method === 'GET' && (incoming.pathname.startsWith('/api/compute/') || isSessionReadPath(incoming.pathname));
    while (recoverRead && readRetries < 2 && upstream.status === 500 && upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'text/html') {
      await upstream.body?.cancel();
      await readRetryDelay(readRetries === 0 ? 250 : 750, signal);
      readRetries += 1;
      upstream = await fetchUpstream(new Request(forwarded, { headers, redirect: 'manual', signal }));
    }
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.set('x-chutes-read-retries', String(readRetries));
    responseHeaders.set('x-robots-tag', 'noindex, nofollow');
    // Of these only the GPUs' public prices may be kept, for as long as the backend says.
    if (incoming.pathname.startsWith('/api/compute/') && incoming.pathname !== '/api/compute/gpu-prices') responseHeaders.set('cache-control', 'no-store');
    // Do not read the body here: this preserves streaming and backpressure.
    return new Response(wholeOrBroken(request.method, upstream.body, responseHeaders), {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch {
    return gatewayError(timedOut ? 504 : 502);
  } finally {
    // Bound connection/header latency without imposing a timer on a live stream.
    clearTimeout(timeout);
  }
}

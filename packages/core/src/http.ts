import { retryAfter } from './decide';
import type { Reply } from './dispatcher';
import { timer } from './util';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const NONE: Reply = { status: 0, body: null, retryAfter: 0, categories: '' };

/**
 * One request under one deadline that covers compression, the request and reading the body (spec 15.2).
 * Never follows a redirect, never throws.
 */
export async function post(fetch: Fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Reply> {
  const abort = typeof AbortController === 'function' ? new AbortController() : undefined;
  let expire!: () => void;
  const deadline = new Promise<Reply>((resolve) => (expire = () => resolve(NONE)));
  const t = timer(() => {
    abort?.abort();
    expire();
  }, timeoutMs);
  const attempt = (async (): Promise<Reply> => {
    const res = await fetch(url, { ...init, method: 'POST', redirect: 'manual', credentials: 'omit', ...(abort ? { signal: abort.signal } : {}) });
    if (res.type === 'opaqueredirect') return { ...NONE, status: 307 };
    const text = await res.text().catch(() => '');
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // a body that is not JSON carries no code
    }
    return { status: res.status, body, retryAfter: retryAfter(res.headers.get('retry-after')), categories: res.headers.get('x-ratelimit-categories') ?? '' };
  })().catch(() => NONE);
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(t);
  }
}

/** gzip through CompressionStream, in browsers, Node 18+ and edge runtimes alike; `null` where it is missing or fails. */
export async function gzip(text: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

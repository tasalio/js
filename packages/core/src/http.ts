import { retryAfter } from './decide';
import type { Reply } from './dispatcher';
import { timer } from './util';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Outgoing = [url: string, init: RequestInit];

const NONE: Reply = { status: 0, body: null, retryAfter: 0, categories: '' };
export const isHtml = (type: string | null | undefined): boolean => /^\s*text\/html\b/i.test(type ?? '');

/**
 * One request under one deadline that covers compression, the request and reading the body (spec 15.2): `request`
 * may still be compressing. Never follows a redirect, never throws.
 */
export async function post(fetch: Fetch, request: Outgoing | Promise<Outgoing>, timeoutMs: number): Promise<Reply> {
  const abort = new AbortController();
  let expire!: () => void;
  const deadline = new Promise<Reply>((resolve) => (expire = () => resolve(NONE)));
  const t = timer(() => {
    abort.abort();
    expire();
  }, timeoutMs);
  const attempt = (async (): Promise<Reply> => {
    // A request ready now goes now: a page on its way out may not get another turn.
    const [url, init] = Array.isArray(request) ? request : await request;
    const res = await fetch(url, { ...init, method: 'POST', redirect: 'manual', credentials: 'omit', signal: abort.signal });
    if (res.type === 'opaqueredirect') return { ...NONE, status: 307 };
    const text = await res.text().catch(() => '');
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // a body that is not JSON carries no code
    }
    return { status: res.status, body, retryAfter: retryAfter(res.headers.get('retry-after')), categories: res.headers.get('x-ratelimit-categories') ?? '', html: isHtml(res.headers.get('content-type')) };
  })().catch(() => NONE);
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(t);
  }
}

/**
 * gzip through CompressionStream, in browsers, Node 18+ and edge runtimes alike; `null` where it is missing
 * or fails. Safari's `Blob.stream()` can fail where a `Response` body does not, and output is checked for
 * the gzip header, since a broken stream has produced garbage without an error.
 */
export async function gzip(text: string): Promise<Uint8Array<ArrayBuffer> | null> {
  // Read off globalThis: Next's Edge Runtime has no CompressionStream, and its build reports every use of the bare name.
  const Gzip = globalThis.CompressionStream;
  if (!Gzip) return null;
  for (const source of [() => new Blob([text]).stream(), () => new Response(text).body!]) {
    try {
      const out = new Uint8Array(await new Response(source().pipeThrough(new Gzip('gzip'))).arrayBuffer());
      if (out[0] === 0x1f && out[1] === 0x8b) return out;
    } catch {
      // the next source, or none
    }
  }
  return null;
}

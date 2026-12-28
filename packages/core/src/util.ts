export type Props = Record<string, unknown>;

export const isObj = (v: unknown): v is Props => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The value when it is an object, else an empty one. */
export const obj = (v: unknown): Props => (isObj(v) ? v : {});

export const now = (): number => Date.now();

/** Milliseconds on a clock that never goes back, for intervals. */
export const mono = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

export const iso = (ms: number = now()): string => new Date(ms).toISOString();

export function str(v: unknown): string {
  try {
    return typeof v === 'string' ? v : String(v);
  } catch {
    return '';
  }
}

export function attempt<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** One byte a character and nothing to repair: nearly every string, and the engine checks it far faster than a loop here. */
const ASCII = /^[\x00-\x7f]*$/;

/** Cuts to at most `max` UTF-8 bytes on a character boundary and replaces lone surrogates, which PHP's JSON parser refuses. */
export function cut(s: string, max: number): string {
  if (ASCII.test(s)) return s.length > max ? s.slice(0, max) : s;
  let out = '';
  let bytes = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let size = c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    let fix = false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) size = 4;
      else fix = true;
    } else if (c >= 0xdc00 && c <= 0xdfff) fix = true;
    if (bytes + size > max) return out + s.slice(start, i);
    bytes += size;
    if (fix) {
      out += s.slice(start, i) + '�';
      start = i + 1;
    } else if (size === 4) i++;
  }
  return start === 0 ? s : out + s.slice(start);
}

/** The last `max` UTF-8 bytes of `s`, whole characters only: the end of a job's output is where it failed. */
export function tail(s: string, max: number): string {
  let n = 0;
  let i = s.length;
  while (i > 0) {
    const c = s.charCodeAt(i - 1);
    const pair = c >= 0xdc00 && c <= 0xdfff && i > 1 && (s.charCodeAt(i - 2) & 0xfc00) === 0xd800;
    const size = pair ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    if (n + size > max) break;
    n += size;
    i -= pair ? 2 : 1;
  }
  return cut(s.slice(i), max);
}

export function bytes(s: string): number {
  if (ASCII.test(s)) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
  }
  return n;
}

let pool = new Uint8Array(0);
let used = 0;
/** Random bytes for ids, drawn 1 KiB at a time: one call into the platform per id costs more than the id. */
function random(n: number): Uint8Array {
  if (used + n > pool.length) {
    pool = new Uint8Array(Math.max(n, 1024));
    used = 0;
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(pool);
    else for (let i = 0; i < pool.length; i++) pool[i] = (Math.random() * 256) | 0;
  }
  return pool.subarray(used, (used += n));
}

export function hex(n: number): string {
  let out = '';
  for (const b of random(n)) out += (b < 16 ? '0' : '') + b.toString(16);
  return out;
}

export function uuid(): string {
  const h = hex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20)}`;
}

/** FNV-1a, 32-bit, over UTF-8 bytes, as a number in [0, 1] (spec section 18). */
export function fnv(unit: string): number {
  let h = 0x811c9dc5;
  const b = ASCII.test(unit) ? undefined : new TextEncoder().encode(unit);
  for (let i = 0; i < (b ?? unit).length; i++) h = Math.imul(h ^ (b ? b[i]! : unit.charCodeAt(i)), 0x01000193) >>> 0;
  return h / 0xffffffff;
}

export const sampled = (rate: number, unit?: string): boolean =>
  rate >= 1 || (rate > 0 && (unit === undefined ? Math.random() : fnv(unit)) < rate);

/** A timer that keeps a Node process alive no longer than it would anyway, and stays outside zone.js. */
export function timer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = (((globalThis as { __zone_symbol__setTimeout?: typeof setTimeout }).__zone_symbol__setTimeout ?? setTimeout) as typeof setTimeout)(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => timer(r, ms));

/** Resolves with the promise's value, or `fallback` once `ms` pass. Never rejects. */
export function within<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<F>((r) => (t = timer(() => r(fallback), ms)))]).finally(() => clearTimeout(t));
}

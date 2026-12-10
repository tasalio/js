import { MAX_DEPTH, MAX_PROPS, MAX_STRING, SENSITIVE } from './limits';
import { attempt, cut, isObj, str, type Props } from './util';

export const FILTERED = '[Filtered]';
const UNSAFE = ['__proto__', 'constructor', 'prototype'];

export interface Bounds {
  readonly redact: readonly string[];
  readonly string?: number;
  readonly depth?: number;
  readonly keys?: number;
}

const words = (s: string) => ` ${s.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_.-]+/).filter(Boolean).join(' ')} `;

/** A key matches an entry when the entry's words appear in it as a run: `user_token`, not `author` (spec section 19). */
export function sensitive(key: string, extra: readonly string[]): boolean {
  const k = words(key);
  return [...SENSITIVE, ...extra].some((s) => s.trim() !== '' && k.includes(words(s)));
}

/** A path without query and fragment, each id, email or token segment as `*` (spec section 19). */
export const reducePath = (path: string): string =>
  path
    .split(/[?#]/)[0]!
    .split('/')
    .map((s) => {
      const d = attempt(() => decodeURIComponent(s), s);
      return /^\d+$/.test(d) || d.includes('@') || (d.length >= 16 && /\d|^[\da-f-]+$/i.test(d)) ? '*' : s;
    })
    .join('/');

/** A URL without userinfo, query and fragment, its path reduced. */
export function reduceUrl(url: string): string {
  const m = /^([a-z][a-z\d+.-]*:\/\/)(?:[^@/?#]*@)?([^/?#]*)(.*)$/is.exec(url);
  return m ? m[1]! + m[2]! + reducePath(m[3]!) : reducePath(url);
}

function keysOf(v: object): string[] {
  try {
    return Object.keys(v).filter((k) => !UNSAFE.includes(k));
  } catch {
    return [];
  }
}

/**
 * A bounded, scrubbed, JSON-safe copy (spec sections 14, 19 and 21): cycles, throwing accessors,
 * BigInt, deep nesting and huge strings all cost at most a placeholder.
 */
export function clean(input: unknown, b: Bounds): Props {
  const budget = { n: 10_000 };
  const out: Props = {};
  if (!isObj(input)) return out;
  let count = 0;
  for (const key of keysOf(input)) {
    if (count >= (b.keys ?? MAX_PROPS)) break;
    const v = value(input, key, 1, b, new Set([input]), budget);
    if (v !== undefined) {
      out[cut(key, 255)] = v;
      count++;
    }
  }
  return out;
}

function value(parent: object, key: string, depth: number, b: Bounds, path: Set<unknown>, budget: { n: number }): unknown {
  if (sensitive(key, b.redact)) return FILTERED;
  try {
    // A getter or a proxy's get trap is the app's code: only stored values are read.
    const own = Object.getOwnPropertyDescriptor(parent, key);
    if (!own) return undefined;
    return 'value' in own ? shape(own.value, depth, b, path, budget) : '[Getter]';
  } catch {
    return '[Unreadable]';
  }
}

function shape(v: unknown, depth: number, b: Bounds, path: Set<unknown>, budget: { n: number }): unknown {
  budget.n--;
  switch (typeof v) {
    case 'string':
      return cut(v, b.string ?? MAX_STRING);
    case 'number':
      return Number.isFinite(v) ? v : null;
    case 'boolean':
      return v;
    case 'undefined':
      return undefined;
    case 'bigint':
    case 'symbol':
      return v.toString();
    case 'function':
      return '[Function]';
  }
  if (v === null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Error) return cut(`${v.name}: ${v.message}`, b.string ?? MAX_STRING);
  const o = v as object;
  if (path.has(o)) return '[Circular]';
  if (depth >= (b.depth ?? MAX_DEPTH) || budget.n <= 0) return Array.isArray(o) ? `[Array(${o.length})]` : '[Object]';
  path.add(o);
  try {
    if (Array.isArray(o)) {
      const items: unknown[] = [];
      for (let i = 0; i < o.length && i < 100 && budget.n > 0; i++) items.push(value(o, String(i), depth + 1, b, path, budget) ?? null);
      return items;
    }
    const out: Props = {};
    for (const key of keysOf(o)) {
      if (budget.n <= 0) break;
      const child = value(o, key, depth + 1, b, path, budget);
      if (child !== undefined) out[cut(key, 255)] = child;
    }
    return out;
  } finally {
    path.delete(o);
  }
}

/** Tags are flat strings (api.md section 9.2). */
export function tagValue(v: unknown): string | undefined {
  if (v === undefined || v === null || typeof v === 'object' || typeof v === 'function') return undefined;
  return cut(str(v), 200);
}

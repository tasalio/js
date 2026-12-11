import { eventId, stamp, type CallOptions, type Core } from './client';
import { BROWSER_NOISE, DENY_MESSAGES, MAX_EXCEPTIONS, MAX_FRAME_STRING, MAX_FRAMES, MAX_MESSAGE, MAX_STACK_RAW, MAX_TYPE, NON_APP_SCHEMES, SLACK } from './limits';
import { FILTERED, reducePath, sensitive, tagValue } from './normalize';
import { matches } from './options';
import { cut, isObj, mono, now, str, type Props } from './util';

export interface Frame {
  file: string;
  line: number;
  col?: number;
  function?: string;
  in_app: boolean;
  debug_id?: string;
  pre_context?: string[];
  context_line?: string;
  post_context?: string[];
}

export interface Exception {
  type: string;
  value: string;
  stack: Frame[];
  stack_raw?: string;
}

const V8 = /^\s*at (?:(.+?)\s+\()?(?:address at |async )?(.+?)(?::(\d+))?(?::(\d+))?\)?\s*$/;
const GECKO = /^\s*(?:([^@]*)@)?(.+?):(\d+)(?::(\d+))?\s*$/;
const NOT_APP = /node_modules|[\\/]vendor[\\/]|^internal[\\/]|\[native code\]/;
// Two letters at least, so a Windows drive is no scheme.
const SCHEME = /^([a-z][a-z\d+.-]+):/i;
const APP_SCHEMES = ['http', 'https', 'file', 'blob', 'app', 'capacitor', 'ionic', 'webpack', 'webpack-internal', 'ng'];

const inApp = (file: string): boolean => {
  const scheme = SCHEME.exec(file)?.[1]?.toLowerCase();
  return !NOT_APP.test(file) && (scheme === undefined || APP_SCHEMES.includes(scheme));
};

/** Engine stack text to wire frames: crash last, 0-based columns (spec section 7.1). */
export function parseStack(stack: unknown): Frame[] {
  if (typeof stack !== 'string') return [];
  const frames: Frame[] = [];
  // Cut before parsing: a 10 MB stack costs what a 64 KiB one does (spec section 27).
  for (let raw of stack.slice(0, MAX_STACK_RAW * 4).split('\n')) {
    raw = raw.slice(0, 1024).trim().replace(/\(error: (.*)\)/, '($1)');
    if (!raw.startsWith('at ') && !raw.includes('@')) continue;
    const m = V8.exec(raw) ?? GECKO.exec(raw);
    if (!m) continue;
    let file = (m[2] ?? '').trim();
    if (!file || /^(native|\[native code\]|unknown location|<anonymous>)$/.test(file)) continue;
    file = /eval at [^(]+\((.+?):\d+:\d+\)/.exec(file)?.[1] ?? file;
    if (file.startsWith('file://')) file = file.slice(7).replace(/^\/([A-Za-z]:)/, '$1');
    const fn = (m[1] ?? '').trim();
    const frame: Frame = { file: cut(file, MAX_FRAME_STRING), line: Number(m[3] ?? 0), in_app: inApp(file) };
    if (fn && fn !== '<anonymous>') frame.function = cut(fn, MAX_FRAME_STRING);
    // Hermes bytecode frames (`address at`) already count columns from 0.
    if (m[4] !== undefined) frame.col = Math.max(0, Number(m[4]) - (raw.includes('address at ') ? 0 : 1));
    frames.push(frame);
    if (frames.length >= MAX_FRAMES * 4) break;
  }
  return collapse(frames).slice(0, MAX_FRAMES).reverse();
}

/** Keeps one copy of a repeated cycle of frames, so a stack overflow is one readable loop. */
function collapse(frames: Frame[]): Frame[] {
  const key = (f?: Frame) => (f ? `${f.file}|${f.function}|${f.line}|${f.col}` : '');
  const out: Frame[] = [];
  for (let i = 0; i < frames.length; ) {
    let skipped = false;
    for (let p = 1; p <= 10 && i + 2 * p <= frames.length; p++) {
      let reps = 1;
      while (i + (reps + 1) * p <= frames.length && frames.slice(i, i + p).every((f, k) => key(f) === key(frames[i + reps * p + k]))) reps++;
      if (reps > 1) {
        out.push(...frames.slice(i, i + p));
        i += reps * p;
        skipped = true;
        break;
      }
    }
    if (!skipped) out.push(frames[i++]!);
  }
  return out;
}

export const errorLike = (v: unknown): v is { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown } =>
  v instanceof Error || (isObj(v) && typeof v['message'] === 'string' && (typeof v['stack'] === 'string' || typeof v['name'] === 'string'));

function one(v: unknown): Exception {
  // A rejected load or a dispatched ErrorEvent: what the event says, never `{"isTrusted":true}`.
  if (typeof Event === 'function' && v instanceof Event) {
    const error = (v as ErrorEvent).error;
    if (errorLike(error)) return one(error);
    return { type: 'Event', value: cut((v as ErrorEvent).message || `Rejected with an Event: ${v.type}`, MAX_MESSAGE), stack: [] };
  }
  if (errorLike(v)) {
    const stack = parseStack(v.stack);
    const e: Exception = { type: cut(str(v.name) || 'Error', MAX_TYPE), value: cut(str(v.message ?? ''), MAX_MESSAGE + SLACK), stack };
    if (!stack.length && typeof v.stack === 'string' && v.stack) e.stack_raw = cut(v.stack.slice(0, MAX_STACK_RAW * 4), MAX_STACK_RAW + SLACK);
    return e;
  }
  if (isObj(v)) {
    for (const k of ['message', 'error', 'reason', 'code', 'name']) {
      if (typeof v[k] === 'string' && v[k]) return { type: 'Error', value: `Rejected with a non-Error value: ${cut(v[k] as string, MAX_MESSAGE)}`, stack: [] };
    }
    let json = '';
    try {
      json = JSON.stringify(v).slice(0, 512);
    } catch {
      // described by its keys alone
    }
    return { type: 'Error', value: cut(`Rejected with a non-Error value: ${json || `object with keys ${Object.keys(v).slice(0, 10).join(', ')}`}`, MAX_MESSAGE), stack: [] };
  }
  return { type: 'Error', value: cut(typeof v === 'string' ? v : `Rejected with a non-Error value: ${str(v)}`, MAX_MESSAGE), stack: [] };
}

/** The cause chain, thrown first, and each error of an `AggregateError` with its own chain, depth first (spec section 7.1). */
export function exceptions(error: unknown): { list: Exception[]; synthetic: boolean } {
  const list: Exception[] = [];
  const seen = new Set<unknown>();
  let synthetic = !errorLike(error);
  for (const todo = [error]; todo.length && list.length < MAX_EXCEPTIONS; ) {
    const v = todo.shift();
    if (v === undefined || v === null || seen.has(v)) continue;
    seen.add(v);
    list.push(one(v));
    if (isObj(v) || v instanceof Error) {
      const errors = (v as Props)['errors'];
      todo.unshift((v as Props)['cause'], ...(Array.isArray(errors) ? errors : []));
    }
  }
  if (!list.length) list.push(one(error));
  if (synthetic && !list[0]!.stack.length) {
    const own = parseStack(new Error().stack).filter((f) => f.in_app);
    if (own.length) list[0]!.stack = own;
  } else synthetic = false;
  return { list, synthetic };
}

export interface Hint extends CallOptions {
  handled?: unknown;
  level?: unknown;
  mechanism?: unknown;
  tags?: unknown;
  context?: unknown;
  fingerprint?: unknown;
  request?: unknown;
}

const LEVELS = ['fatal', 'error', 'warning', 'info'];

/**
 * React's component stack becomes the error's `cause`, a frame list like any other, so source maps apply
 * to it and an error with no stack of its own (Android render errors) still has one. A cause already set stays.
 */
export function withComponents(error: unknown, info?: { componentStack?: string | null }): unknown {
  const stack = info?.componentStack;
  if (stack && error instanceof Error && error.cause === undefined) {
    const components = new Error(error.message);
    components.name = `React ErrorBoundary ${error.name}`;
    components.stack = stack;
    try {
      error.cause = components;
    } catch {
      // a frozen error is sent as it is
    }
  }
  return error;
}

/**
 * The error valve (spec section 7.4): `max` of one `key` per window, or with `trickle` `max` and then one per window.
 * At most 50 keys are remembered, the least recently seen forgotten first.
 */
function admit(c: Core, key: string, max: number, windowMs: number, trickle = false): boolean {
  const t = mono();
  let [sent, since] = c.valve.get(key) ?? [0, t];
  const due = t - since >= windowMs;
  if (due && !trickle) [sent, since] = [0, t];
  const ok = sent < max || (trickle && due);
  c.valve.delete(key);
  c.valve.set(key, [sent + 1, trickle && ok ? t : since]);
  if (c.valve.size > 50) c.valve.delete(c.valve.keys().next().value!);
  return ok;
}

/** Builds and submits an error record; returns its `event_id`, or '' when dropped. */
export function capture(c: Core, error: unknown, hint: Hint = {}, message?: string): string {
  return (
    c.guard('captureException', () => {
      const d = c.d;
      if (!d || !c.o.errors || !c.allowed('error')) return '';
      if (typeof error === 'object' && error !== null) {
        if (c.seen.has(error)) return '';
        c.seen.add(error);
      }
      const h: Hint = isObj(hint) ? hint : {};
      const scope = c.scope();
      const { list, synthetic } = message === undefined ? exceptions(error) : { list: [{ type: 'Message', value: cut(message, MAX_MESSAGE + SLACK), stack: [] } as Exception], synthetic: true };
      if (message !== undefined) list[0]!.stack = parseStack(new Error().stack).filter((f) => f.in_app);
      c.emit('frames', list);
      const who = c.actor(scope, h as Props) ?? {};
      const top = list[0]!;
      const crash = top.stack[top.stack.length - 1];
      const shape = `${top.type}|${top.value}|${crash?.file}|${crash?.line}|${who.user_id}|${who.device_id}`;
      const t = now();
      for (const [k, at] of c.recent) if (t - at > 5000) c.recent.delete(k);
      if (c.recent.has(shape)) return d.count('deduplicated', 'error'), '';
      c.recent.set(shape, t);
      const auto = c.client && h.mechanism !== undefined && h.mechanism !== 'manual';
      if (!admit(c, `${top.type}|${top.value}|${crash?.file}|${crash?.line}`, c.o.maxErrorsPerMinute, 60_000) || (auto && !admit(c, `type ${top.type}`, 10, 10_000, true))) return d.count('ratelimit', 'error'), '';
      const tags = { ...scope.tags };
      if (isObj(h.tags)) for (const [k, v] of Object.entries(h.tags)) if (tagValue(v) !== undefined) tags[k.slice(0, 32)] = sensitive(k, c.redact) ? FILTERED : tagValue(v)!;
      const mechanism = { type: typeof h.mechanism === 'string' ? h.mechanism : 'manual', handled: h.handled !== false, synthetic };
      const level = typeof h.level === 'string' && LEVELS.includes(h.level) ? h.level : 'error';
      const record: Props = {
        event_id: eventId(h.eventId),
        timestamp: h.timestamp === undefined ? stamp(t) : stamp(h.timestamp),
        level,
        environment: c.o.environment,
        ...(c.o.release ? { release: c.o.release } : {}),
        ...who,
        trace_id: c.trace(scope).t,
        span_id: c.trace(scope).s,
        exceptions: list,
        mechanism,
        breadcrumbs: scope.crumbs.slice(),
        tags,
        context: { ...c.context(scope), ...(scope.route ? { $route: scope.route } : {}), ...scope.ctx, ...c.clean(h.context) },
      };
      const request = isObj(h.request) ? c.clean(h.request) : scope.request && { ...scope.request, url: scope.route ?? reducePath(str(scope.request['url'])) };
      if (request) record['request'] = request;
      if (Array.isArray(h.fingerprint)) record['fingerprint'] = h.fingerprint.slice(0, 8).map((p) => cut(str(p), 128));
      c.emit('capture', record);
      return c.submit('error', record, c.o.beforeSend, c.o.errorSampleRate) ? (record['event_id'] as string) : '';
    }) ?? ''
  );
}

export function captureMessage(c: Core, message: unknown, level?: unknown, hint?: unknown): string {
  const h = isObj(level) ? level : isObj(hint) ? hint : {};
  const lvl = typeof level === 'string' ? level : h['level'] ?? 'info';
  return typeof message === 'string' && message ? capture(c, undefined, { ...h, level: lvl }, message) : (c.log.warn('captureMessage needs a message'), '');
}

/** The debug-id registries, stack to id, merged so that for one file `_tasalioDebugIds` wins over `_sentryDebugIds`, and that over Turbopack's `_debugIds` (spec section 24). */
export const debugIds = (): Props => Object.assign({}, ...['_debugIds', '_sentryDebugIds', '_tasalioDebugIds'].map((k) => (globalThis as Props)[k]));

/** Debug ids on frames from the registries (spec section 24), and known noise and `ignoreErrors` dropped before the hook (spec section 7.3). */
export function installNoise(c: Core): void {
  let cache: Map<string, string> | undefined;
  let size = -1;
  c.on('frames', (list) => {
    const registry = debugIds();
    const keys = Object.keys(registry);
    if (!keys.length) return;
    if (!cache || keys.length !== size) {
      cache = new Map();
      size = keys.length;
      for (const k of keys) {
        const file = parseStack(k).pop()?.file;
        if (file && typeof registry[k] === 'string') cache.set(file, registry[k] as string);
      }
    }
    for (const e of list as Exception[]) for (const f of e.stack) if (cache.has(f.file)) f.debug_id = cache.get(f.file)!.slice(0, 64);
  });
  c.noise = (r) => {
    const list = Array.isArray(r['exceptions']) ? (r['exceptions'] as Exception[]) : [];
    const top = list[0];
    if (!top) return undefined;
    const message = str(top.value);
    if (DENY_MESSAGES.some((m) => message.includes(m))) return 'known noise';
    if (c.client) {
      const frames = top.stack ?? [];
      if (frames.length && frames.every((f) => NON_APP_SCHEMES.some((s) => str(f.file).startsWith(s)))) return 'every frame is in a browser extension';
      if (BROWSER_NOISE.some((p) => p.test(message))) return 'known browser noise';
    }
    if (matches(c.ignore, message) || matches(c.ignore, str(top.type)) || matches(c.ignore, `${top.type}: ${message}`)) return 'ignoreErrors';
    return undefined;
  };
}

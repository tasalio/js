import { MAX_BREADCRUMBS, MAX_TAGS, SLACK } from './limits';
import { clean, FILTERED, sensitive, tagValue } from './normalize';
import type { KeyEntry } from './redact';
import type { Breadcrumb } from './options';
import { onConsole } from './patch';
import { hex, iso, isObj, str, type Props } from './util';
import type { Core } from './client';

export interface Trace {
  /** trace id */
  t: string;
  /** the active span id */
  s: string;
  /** the remote parent span id */
  p?: string;
  sampled?: boolean;
  /** `ot=th:<hex>` when this process sampled the root at a rate below 1 (spec section 10.2). */
  ts?: string;
}

export const newTrace = (sampled?: boolean): Trace => ({ t: hex(16), s: hex(8), ...(sampled === undefined ? {} : { sampled }) });

/** What annotates records in one unit of work: the page in a browser, a request or job on a server. */
export interface Scope {
  user?: string;
  device?: string;
  session?: string;
  tags: Record<string, string>;
  ctx: Props;
  props: Props;
  crumbs: Breadcrumb[];
  trace: Trace;
  request?: Props;
  route?: string;
}

export const newScope = (): Scope => ({ tags: {}, ctx: {}, props: {}, crumbs: [], trace: newTrace() });

export const fork = (s: Scope): Scope => ({ ...s, tags: { ...s.tags }, ctx: { ...s.ctx }, props: { ...s.props }, crumbs: s.crumbs.slice(), trace: { ...s.trace } });

// Each takes anything and does nothing harmful with it (spec section 21).
const op =
  <A extends unknown[]>(name: string, fn: (c: Core, s: Scope, ...a: A) => void) =>
  (c: Core, s: Scope, ...a: A): void =>
    void c.guard(name, () => fn(c, s, ...a));

export const setTag = /* @__PURE__ */ op('setTag', (c, s, key: unknown, value: unknown) => {
  const v = tagValue(value);
  if (typeof key !== 'string' || !key || v === undefined) return c.log.warn('setTag: needs a string key and a scalar value');
  if (!(key in s.tags) && Object.keys(s.tags).length >= MAX_TAGS) return c.log.warn(`setTag: over ${MAX_TAGS} tags, "${key}" ignored`);
  s.tags[key.slice(0, 32)] = sensitive(key, c.redact) ? FILTERED : v;
});

export const setTags = /* @__PURE__ */ op('setTags', (c, s, tags: unknown) => {
  if (!isObj(tags)) return c.log.warn('setTags: needs an object');
  for (const key of Object.keys(tags)) setTag(c, s, key, tags[key]);
});

/** `setContext(name, map)` nests under `name`; `setContext(map)` merges flat. `null` removes. */
export const setContext = /* @__PURE__ */ op('setContext', (c, s, name: unknown, map?: unknown) => {
  if (isObj(name)) return void Object.assign(s.ctx, c.clean(name));
  if (typeof name === 'string' && name && map === null) delete s.ctx[name];
  else if (typeof name === 'string' && name && isObj(map)) s.ctx[name] = c.clean(map);
  else c.log.warn('setContext: needs a name and an object');
});

export const register = /* @__PURE__ */ op('register', (c, s, props: unknown, once?: boolean) => {
  if (!isObj(props)) return c.log.warn('register: needs an object');
  for (const [k, v] of Object.entries(c.clean(props))) if (!once || !(k in s.props)) s.props[k] = v;
  c.changed(s);
});

export const unregister = /* @__PURE__ */ op('unregister', (c, s, key: unknown) => {
  if (typeof key !== 'string') return c.log.warn('unregister: needs a key');
  delete s.props[key];
  c.changed(s);
});

let crumbing = false;
export const addBreadcrumb = /* @__PURE__ */ op('addBreadcrumb', (c, s, crumb: unknown) => {
  if (!isObj(crumb)) return c.log.warn('addBreadcrumb: needs an object');
  let b: unknown = {
    timestamp: typeof crumb['timestamp'] === 'string' ? crumb['timestamp'] : iso(),
    category: str(crumb['category'] ?? 'manual').slice(0, 64),
    ...(crumb['message'] === undefined ? {} : { message: str(crumb['message']).slice(0, 1024 + SLACK) }),
    ...(typeof crumb['level'] === 'string' ? { level: crumb['level'] } : {}),
    ...(typeof crumb['type'] === 'string' ? { type: crumb['type'] } : {}),
    ...(isObj(crumb['data']) ? { data: clean(crumb['data'], { redact: c.redact, string: 1024 + SLACK }) } : {}),
  };
  const hook = c.o.beforeBreadcrumb;
  if (hook) {
    // A crumb the hook itself makes, such as a console line it writes, would call it again without end.
    if (crumbing) return;
    crumbing = true;
    try {
      b = hook(b as Breadcrumb);
    } finally {
      crumbing = false;
    }
    if (!isObj(b)) return;
  }
  s.crumbs.push(b as Breadcrumb);
  if (s.crumbs.length > MAX_BREADCRUMBS) s.crumbs.splice(0, s.crumbs.length - MAX_BREADCRUMBS);
  c.emit('breadcrumb', b);
});

/** A console line as text, bounded: a large object costs a few hundred bytes of work, not a full `JSON.stringify`. */
export function line(args: unknown[], redact: readonly KeyEntry[]): string {
  let out = '';
  for (const a of args) {
    if (out.length > 1024) break;
    const v = typeof a === 'string' ? a : a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'object' && a ? JSON.stringify(clean({ a }, { redact, depth: 3, string: 200 })['a']) : str(a);
    out += (out ? ' ' : '') + v;
  }
  return out;
}

/** Console lines as breadcrumbs on the client's page scope, except the SDK's own. Returns the stop. */
export const consoleCrumbs = (c: Core & { page: Scope }): (() => void) =>
  onConsole((level, args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[tasalio]')) return;
    addBreadcrumb(c, c.page, { category: 'console', level: level === 'warn' ? 'warning' : level === 'log' ? 'info' : level, message: line(args, c.redact) });
  });

export const setUser = /* @__PURE__ */ op('setUser', (c, s, user: unknown) => c.setUser(s, user));

/** The scope `withScope` hands to its callback: every method acts on that scope alone. */
export const handle = (c: Core | undefined, s: Scope = newScope()) => {
  const m =
    <A extends unknown[]>(fn: (c: Core, s: Scope, ...a: A) => void) =>
    (...a: A) =>
      c && fn(c, s, ...a);
  return {
    setTag: m(setTag) as (key: string, value: string | number | boolean) => void,
    setTags: m(setTags) as (tags: Record<string, string | number | boolean>) => void,
    setContext: m(setContext) as (name: string | Record<string, unknown>, context?: Record<string, unknown> | null) => void,
    setUser: m(setUser) as (user: string | number | { id: string | number } | null) => void,
    register: m(register) as (properties: Record<string, unknown>) => void,
    registerOnce: m((c, s, p: unknown) => register(c, s, p, true)) as (properties: Record<string, unknown>) => void,
    unregister: m(unregister) as (key: string) => void,
    addBreadcrumb: m(addBreadcrumb) as (crumb: Breadcrumb) => void,
  };
};
export type ScopeHandle = ReturnType<typeof handle>;

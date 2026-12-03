import { MAX_BREADCRUMBS, MAX_TAGS } from './limits';
import { clean, FILTERED, sensitive, tagValue } from './normalize';
import type { Breadcrumb } from './options';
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

/**
 * What annotates records in one unit of work: the page in a browser, a request or job on a server.
 * Every method takes anything and does nothing harmful with it (spec section 21).
 */
export class Scope {
  user?: string;
  device?: string;
  session?: string;
  tags: Record<string, string> = {};
  ctx: Props = {};
  props: Props = {};
  crumbs: Breadcrumb[] = [];
  trace: Trace = newTrace();
  request?: Props;
  route?: string;

  constructor(readonly c: Core) {}

  clone(): Scope {
    const s = new Scope(this.c);
    Object.assign(s, this, { tags: { ...this.tags }, ctx: { ...this.ctx }, props: { ...this.props }, crumbs: this.crumbs.slice(), trace: { ...this.trace } });
    return s;
  }

  setUser(user: unknown): void {
    this.c.guard('setUser', () => this.c.setUser(this, user));
  }

  setTag(key: unknown, value: unknown): void {
    this.c.guard('setTag', () => {
      const v = tagValue(value);
      if (typeof key !== 'string' || !key || v === undefined) return this.c.log.warn('setTag takes a string key and a scalar value; ignored');
      if (!(key in this.tags) && Object.keys(this.tags).length >= MAX_TAGS) return this.c.log.warn(`at most ${MAX_TAGS} tags; "${key}" was ignored`);
      this.tags[key.slice(0, 32)] = sensitive(key, this.c.redact) ? FILTERED : v;
    });
  }

  setTags(tags: unknown): void {
    this.c.guard('setTags', () => {
      if (!isObj(tags)) return this.c.log.warn('setTags takes an object; ignored');
      for (const key of Object.keys(tags)) this.setTag(key, tags[key]);
    });
  }

  /** `setContext(name, map)` nests under `name`; `setContext(map)` merges flat. `null` removes. */
  setContext(name: unknown, map?: unknown): void {
    this.c.guard('setContext', () => {
      if (isObj(name)) return void Object.assign(this.ctx, this.c.clean(name));
      if (typeof name !== 'string' || !name) return this.c.log.warn('setContext takes a name and an object; ignored');
      if (map === null) delete this.ctx[name];
      else if (isObj(map)) this.ctx[name] = this.c.clean(map);
      else this.c.log.warn('setContext takes a name and an object; ignored');
    });
  }

  register(props: unknown): void {
    this.c.guard('register', () => {
      if (!isObj(props)) return this.c.log.warn('register takes an object; ignored');
      Object.assign(this.props, this.c.clean(props));
      this.c.changed(this);
    });
  }

  registerOnce(props: unknown): void {
    this.c.guard('registerOnce', () => {
      if (!isObj(props)) return this.c.log.warn('registerOnce takes an object; ignored');
      for (const [k, v] of Object.entries(this.c.clean(props))) if (!(k in this.props)) this.props[k] = v;
      this.c.changed(this);
    });
  }

  unregister(key: unknown): void {
    this.c.guard('unregister', () => {
      if (typeof key !== 'string') return this.c.log.warn('unregister takes a key; ignored');
      delete this.props[key];
      this.c.changed(this);
    });
  }

  addBreadcrumb(crumb: unknown): void {
    this.c.guard('addBreadcrumb', () => {
      if (!isObj(crumb)) return this.c.log.warn('addBreadcrumb takes an object; ignored');
      let b: unknown = {
        timestamp: typeof crumb['timestamp'] === 'string' ? crumb['timestamp'] : iso(),
        category: str(crumb['category'] ?? 'manual').slice(0, 64),
        ...(crumb['message'] === undefined ? {} : { message: str(crumb['message']).slice(0, 1024) }),
        ...(typeof crumb['level'] === 'string' ? { level: crumb['level'] as Breadcrumb['level'] } : {}),
        ...(typeof crumb['type'] === 'string' ? { type: crumb['type'] } : {}),
        ...(isObj(crumb['data']) ? { data: clean(crumb['data'], { redact: this.c.redact, string: 1024 }) } : {}),
      };
      const hook = this.c.o.beforeBreadcrumb;
      if (hook) {
        b = hook(b as Breadcrumb);
        if (!isObj(b)) return;
      }
      this.crumbs.push(b as Breadcrumb);
      if (this.crumbs.length > MAX_BREADCRUMBS) this.crumbs.splice(0, this.crumbs.length - MAX_BREADCRUMBS);
      this.c.emit('breadcrumb', b);
    });
  }
}

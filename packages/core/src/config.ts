import type { Core } from './client';
import type { Category } from './dispatcher';
import { isObj, obj, str, within, type Props } from './util';

const newer = (want: string, have: string): boolean => {
  const a = want.split(/[.-]/).map(Number);
  const b = have.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
};

/** Stands in for a config not read yet, or that could not be: what the project hides is not known, so nothing is recorded and all text is masked. */
export const UNREAD: Props = { replay: { enabled: false, mask_all_text: true } };

/**
 * Reads `GET /v1/config` in the background (spec section 22). The server can turn things down or fill what the
 * code left unset; it never raises what the code set.
 */
export function remoteConfig(c: Core, get: (url: string) => Promise<Response>): Promise<Props> {
  const load = get(`${c.o.host}/v1/config`).then((r): unknown => r.ok && r.json()).catch(() => 0);
  return within(load, c.o.requestTimeoutMs, 0).then((body) => {
    const read = isObj(body) ? body : UNREAD;
    c.guard('remote config', () => apply(c, read));
    return read;
  });
}

const PRODUCTS: Record<string, Category[]> = { events: ['event', 'identify'], errors: ['error'], logs: ['log'], traces: ['span'], web: [] };
const RATES = ['eventSampleRate', 'errorSampleRate', 'tracesSampleRate'];

/** Each config replaces the last: what it no longer turns down is the code's own again, never more (spec section 22). */
export function apply(c: Core, body: Props): void {
  const d = c.d ?? c.paused;
  if (!d) return;
  const own = (c.own ??= Object.fromEntries([...Object.keys(PRODUCTS), ...RATES].map((k) => [k, c.o[k] ?? true])));
  const min = body['min_sdk_version'];
  const wanted = isObj(min) ? str(min[c.lib] ?? '') : '';
  const off = body['enabled'] === false;
  if (off || (wanted && newer(wanted, c.version))) {
    if (!off) c.log.warn(`${c.lib} ${c.version} is below the project's minimum ${wanted}; nothing is sent. Upgrade`);
    for (const r of d.routes) r.q = [];
    d.stopped = true;
    c.d = undefined;
    // Below the minimum is for good; `enabled: false` lasts until a config says otherwise.
    c.paused = off ? d : undefined;
    c.queueChanged();
    return;
  }
  if (c.paused) {
    d.stopped = false;
    c.d = d;
    c.paused = undefined;
  }
  const services = obj(body['services']);
  for (const [name, cats] of Object.entries(PRODUCTS)) {
    c.o[name] = services[name] !== false && own[name];
    if (services[name] === false) d.remove(d.routes.flatMap((r) => r.q).filter((e) => cats.includes(e.c)));
  }
  for (const name of RATES) {
    const v = body[name.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`)];
    c.o[name] = typeof v !== 'number' || v < 0 || v > 1 ? own[name] : c.o.$given[name] === undefined ? v : Math.min(v, own[name] as number);
  }
  c.emit('config', body);
}

import type { Core } from './client';
import type { Category } from './dispatcher';
import { isObj, str, within, type Props } from './util';

const newer = (want: string, have: string): boolean => {
  const a = want.split(/[.-]/).map(Number);
  const b = have.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
};

/**
 * Reads `GET /v1/config` once, in the background (spec section 22). The server can turn things down
 * or fill what the code left unset; it never raises what the code set.
 */
export function remoteConfig(c: Core, get: (url: string) => Promise<Response>): Promise<Props> {
  const url = `${c.o.host}/v1/config?_k=${encodeURIComponent(c.o.key)}`;
  const load = get(url).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  return within(load, c.o.requestTimeoutMs, {}).then((body) => {
    c.guard('remote config', () => apply(c, isObj(body) ? body : {}));
    return isObj(body) ? body : {};
  });
}

export function apply(c: Core, body: Props): void {
  const d = c.d;
  if (!d) return;
  const min = body['min_sdk_version'];
  const wanted = typeof min === 'string' ? min : isObj(min) ? str(min[c.lib] ?? '') : '';
  const off = body['enabled'] === false;
  if (off || (wanted && newer(wanted, c.version))) {
    if (!off) c.log.warn(`this SDK (${c.lib} ${c.version}) is below the project's minimum version ${wanted} and sends nothing; please upgrade`);
    for (const r of d.routes) r.q = [];
    d.stopped = true;
    c.d = undefined;
    c.queueChanged();
    return;
  }
  const services = isObj(body['services']) ? body['services'] : {};
  const product: Record<string, Category[]> = { events: ['event'], errors: ['error'], logs: ['log'], traces: ['span'] };
  for (const [name, cats] of Object.entries(product)) {
    if (services[name] !== false) continue;
    c.o[name] = false;
    d.remove(d.routes.flatMap((r) => r.q).filter((e) => cats.includes(e.c)));
  }
  for (const name of ['eventSampleRate', 'errorSampleRate', 'tracesSampleRate']) {
    const v = body[name.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`)];
    if (typeof v !== 'number' || v < 0 || v > 1) continue;
    c.o[name] = c.o.$given[name] === undefined ? v : Math.min(v, c.o[name] as number);
  }
  c.emit('config', body);
}

export type Persistence = 'localStorage+cookie' | 'cookie' | 'localStorage' | 'memory';

export interface Store {
  get(key: string): string | null;
  set(key: string, value: string): void;
  del(key: string): void;
}

const memory = (): Store => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), del: (k) => void m.delete(k) };
};

function local(): Store | null {
  try {
    const s = window.localStorage;
    if (!s) return null;
    return {
      get: (k) => {
        try {
          return s.getItem(k);
        } catch {
          return null;
        }
      },
      set: (k, v) => {
        try {
          s.setItem(k, v);
        } catch {
          // full or blocked: the value lives in memory for this page
        }
      },
      del: (k) => {
        try {
          s.removeItem(k);
        } catch {
          // blocked storage has nothing to remove
        }
      },
    };
  } catch {
    return null;
  }
}

let jar: string | undefined;
let held = 0;
/** Cookie reads inside `fn` share one read of `document.cookie`: each is a round trip to another process. */
export function batch<T>(fn: () => T): T {
  held++;
  try {
    return fn();
  } finally {
    if (!--held) jar = undefined;
  }
}

export function readCookie(name: string): string | null {
  try {
    for (const part of (held ? (jar ??= document.cookie) : document.cookie).split(';')) {
      const i = part.indexOf('=');
      if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim()) || null;
    }
  } catch {
    // cookies disabled or a sandboxed frame
  }
  return null;
}

function writeCookie(name: string, value: string, maxAge: number, domain: string): void {
  try {
    jar = undefined;
    document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}${domain ? `; Domain=${domain}` : ''}`;
  } catch {
    // cookies disabled
  }
}

/** The widest domain this page may set a cookie on, found by trying: `.example.com` for `app.example.com`. */
function registrableDomain(): string {
  const host = location.hostname;
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return '';
  const labels = host.split('.');
  for (let i = labels.length - 2; i >= 0; i--) {
    const domain = `.${labels.slice(i).join('.')}`;
    writeCookie('tsl_probe', '1', 5, domain);
    if (readCookie('tsl_probe') === '1') {
      writeCookie('tsl_probe', '', 0, domain);
      return domain;
    }
  }
  return '';
}

function cookies(crossSubdomain: boolean): Store | null {
  if (!navigator.cookieEnabled) return null;
  const domain = crossSubdomain ? registrableDomain() : '';
  return { get: readCookie, set: (k, v) => writeCookie(k, v, 31_536_000, domain), del: (k) => writeCookie(k, '', 0, domain) };
}

/**
 * `ids` holds `tsl_did` and `tsl_ses` (cookies first, so a server can read them), `data` the rest.
 * Created only once writing is allowed (spec section 17).
 */
export function stores(persistence: Persistence, crossSubdomain: boolean): { ids: Store; data: Store } {
  if (persistence === 'memory') return { ids: memory(), data: memory() };
  const ls = persistence === 'cookie' ? null : local();
  const jar = persistence === 'localStorage' ? null : cookies(crossSubdomain);
  const ids = jar && ls ? { get: (k: string) => jar.get(k) ?? ls.get(k), set: (k: string, v: string) => (jar.set(k, v), ls.set(k, v)), del: (k: string) => (jar.del(k), ls.del(k)) } : (jar ?? ls ?? memory());
  return { ids, data: ls ?? memory() };
}

/** The consent decision on this host alone: no cookie-domain probe, no other key (spec section 17). */
export function decide(persistence: Persistence, value: string): void {
  if (persistence === 'memory') return;
  if (persistence !== 'localStorage') writeCookie('tsl_consent', value, 31_536_000, '');
  if (persistence !== 'cookie') local()?.set('tsl_consent', value);
}

/** Reads without writing: a stored consent or device from an earlier page. */
export const peek = (key: string): string | null => readCookie(key) ?? local()?.get(key) ?? null;

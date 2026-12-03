import { BLOCKED_IDS, MAX_TRAIT_KEY, MAX_TRAIT_VALUE, MAX_TRAITS, RESERVED_TRAITS, TRAIT_ALIASES } from './limits';
import { bytes, isObj, type Props } from './util';

export type TraitValue = string | number | boolean;
export type Traits = Record<string, TraitValue>;
export interface TraitDrop {
  key: string;
  code: 'reserved_key' | 'value_too_large' | 'invalid_type' | 'conflicting_op' | 'key_too_large' | 'too_many_keys';
}
export interface ParsedTraits {
  set: Traits;
  setOnce: Traits;
  unset: string[];
  drops: TraitDrop[];
}

/** A user or device id after trimming, or `undefined` when it is not one (spec section 4.3). Numbers are ids. */
export function validId(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string') return undefined;
  const id = v.trim();
  return id && bytes(id) <= 255 && !BLOCKED_IDS.includes(id.toLowerCase()) ? id : undefined;
}

export function traitKey(key: string): string | null {
  if (key.startsWith('$')) return RESERVED_TRAITS.includes(key) ? key : null;
  return TRAIT_ALIASES[key.toLowerCase().replace(/_/g, '')] ?? key;
}

/** spec/fixtures/traits.json: set, setOnce and unset as flat scalars, `$set` winning conflicts. */
export function parseTraits(ops: { $set?: unknown; $set_once?: unknown; $unset?: unknown }): ParsedTraits {
  const drops: TraitDrop[] = [];
  let room = MAX_TRAITS;
  const key = (raw: string): string | null => {
    const k = traitKey(raw);
    if (k === null) drops.push({ key: raw, code: 'reserved_key' });
    else if (bytes(k) > MAX_TRAIT_KEY) drops.push({ key: raw, code: 'key_too_large' });
    else if (room <= 0) drops.push({ key: k, code: 'too_many_keys' });
    else return k;
    return null;
  };
  const map = (input: unknown): Traits => {
    const out: Traits = {};
    if (!isObj(input)) return out;
    for (const raw of Object.keys(input)) {
      const v = (input as Props)[raw];
      if (v === undefined || raw === '__proto__') continue;
      const k = traitKey(raw) ?? raw;
      if (typeof v === 'string' ? bytes(v) > MAX_TRAIT_VALUE : typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'boolean') {
        if (traitKey(raw) === null) drops.push({ key: raw, code: 'reserved_key' });
        else drops.push({ key: k, code: typeof v === 'string' ? 'value_too_large' : 'invalid_type' });
        continue;
      }
      const ok = key(raw);
      if (ok === null) continue;
      out[ok] = v as TraitValue;
      room--;
    }
    return out;
  };
  const set = map(ops.$set);
  const setOnce = map(ops.$set_once);
  const unset: string[] = [];
  for (const raw of Array.isArray(ops.$unset) ? (ops.$unset as unknown[]) : []) {
    if (typeof raw !== 'string' || raw === '') {
      drops.push({ key: '', code: 'invalid_type' });
      continue;
    }
    const k = key(raw);
    if (k !== null && !unset.includes(k)) {
      unset.push(k);
      room--;
    }
  }
  for (const k of Object.keys(setOnce)) {
    if (k in set) {
      delete setOnce[k];
      drops.push({ key: k, code: 'conflicting_op' });
    }
  }
  return {
    set,
    setOnce,
    unset: unset.filter((k) => (k in set || k in setOnce ? (drops.push({ key: k, code: 'conflicting_op' }), false) : true)),
    drops,
  };
}

export const describeDrop = (d: TraitDrop): string => `trait "${d.key.slice(0, 40)}" was dropped: ${d.code}`;

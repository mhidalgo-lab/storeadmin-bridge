// SPDX-License-Identifier: Apache-2.0
// The default export of a module can hold getters, proxies and objects that change later. The declaration is copied
// once into plain data, and only the copy is checked and used, so what was checked is what runs.

const MAX_DEPTH = 12;
const MAX_NODES = 20_000;
const MAX_CHARS = 131_072;

export class NotPlain extends Error {}

/** An object written as `{ }`, of any realm, not an instance of a class. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** The copier shares its limits over one value: however it is built, the copy is small. */
export function copier(): (value: unknown, where: string, depth: number) => unknown {
  let nodes = 0;
  let chars = 0;
  const copy = (value: unknown, where: string, depth: number): unknown => {
    const refuse = (why: string): never => {
      throw new NotPlain(`${where || 'it'} ${why}`);
    };
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) refuse('is too large or nested too deep');
    if (typeof value === 'string') {
      chars += value.length;
      if (chars > MAX_CHARS) refuse('makes the text too large');
      return value;
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : refuse('is not a finite number');
    if (typeof value !== 'object') return refuse('is not plain data');
    if (Array.isArray(value)) {
      const length = value.length;
      if (length > MAX_NODES) refuse('is too long');
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) out.push(copy(value[i], `${where}.${i}`, depth + 1));
      return out;
    }
    if (!isPlainObject(value)) refuse('is not plain data');
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object)) {
      if (key === '__proto__') refuse('has a key called __proto__');
      chars += key.length;
      const v: unknown = (value as Record<string, unknown>)[key];
      // A key left undefined is a key left out.
      if (v !== undefined)
        out[key] = copy(v, where === '' ? key.slice(0, 40) : `${where}.${key.slice(0, 40)}`, depth + 1);
    }
    return out;
  };
  return copy;
}

/** A copy of plain data. Throws `NotPlain`, or what a getter or proxy throws. */
export const plainCopy = (value: unknown, where = ''): unknown => copier()(value, where, 0);

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

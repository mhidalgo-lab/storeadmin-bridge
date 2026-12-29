// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { STORE_SCOPES, type ToolDefinition } from './tool.ts';

const NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const PACK_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Input property names that look like secrets: secrets are never tool arguments. */
export const SECRET_FIELD_RE: RegExp =
  /token|api[_-]?key|apikey|password|passwd|secret|authorization|cookie|session|credential|private[_-]?key|signature|\botp\b/i;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface SelectOptions {
  /** Tool names granted to the caller; undefined: every tool of the packs. */
  readonly allowed?: Iterable<string>;
  /** Packs switched on for the caller; undefined: every pack. */
  readonly packs?: Iterable<string>;
  /** The per-call upstream request budget: tools whose declared cost exceeds it are hidden. */
  readonly maxCost?: number;
  /** The caller is limited to some stores: tools with store scope `hidden` are not selected. */
  readonly storeScoped?: boolean;
}

/** Every property name anywhere in a JSON Schema. */
export function collectPropertyNames(schema: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (depth > 32 || schema === null || typeof schema !== 'object') return out;
  if (Array.isArray(schema)) {
    for (const s of schema) collectPropertyNames(s, out, depth + 1);
    return out;
  }
  const obj = schema as Record<string, unknown>;
  for (const key of ['properties', '$defs', 'definitions']) {
    const v = obj[key];
    if (v === null || typeof v !== 'object') continue;
    for (const [name, child] of Object.entries(v)) {
      if (key === 'properties') out.add(name);
      collectPropertyNames(child, out, depth + 1);
    }
  }
  for (const key of ['items', 'prefixItems', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not']) {
    const v = obj[key];
    if (v && typeof v === 'object') collectPropertyNames(v, out, depth + 1);
  }
  return out;
}

/** The JSON Schema (2020-12) clients see for a tool's input. */
export function inputJsonSchema(def: Pick<ToolDefinition, 'inputSchema'>): Record<string, unknown> {
  return z.toJSONSchema(def.inputSchema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
}

/**
 * The catalogue of tool definitions. It holds definitions only, never request data. Tools not selected for a caller
 * are not registered on that caller's MCP server, so they are neither listed nor callable.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition>();

  register(def: ToolDefinition): this {
    const fail = (what: string): never => {
      throw new RegistryError(`Tool "${def.name}" ${what}.`);
    };
    if (!NAME_RE.test(def.name) || def.name.length > 64) fail('must be snake_case, at most 64 characters');
    if (this.#tools.has(def.name)) fail('is registered twice');
    if (typeof def.title !== 'string' || def.title.trim() === '' || def.title.length > 40)
      fail('needs a title of at most 40 characters');
    if (typeof def.description !== 'string' || def.description.trim().length < 20)
      fail('needs a real description (agents choose tools by it)');
    if (def.kind !== 'read') fail(`has kind "${String(def.kind)}": only read tools exist (ADR-0011)`);
    if (!PACK_RE.test(def.pack)) fail('needs a pack id in kebab-case');
    if (!(STORE_SCOPES as readonly string[]).includes(def.storeScope))
      fail(`needs a storeScope: ${STORE_SCOPES.join(', ')}`);
    if (!Number.isInteger(def.cost) || def.cost < 0)
      fail('needs a cost: a non-negative integer of upstream requests');
    const secretLike = [...collectPropertyNames(inputJsonSchema(def))].filter((n) => SECRET_FIELD_RE.test(n));
    if (secretLike.length > 0)
      fail(`has secret-like field(s) ${secretLike.join(', ')}: secrets are never tool arguments`);
    this.#tools.set(def.name, def);
    return this;
  }

  list(): ToolDefinition[] {
    return [...this.#tools.values()];
  }

  /** Tools for one caller: registered ∩ granted names ∩ packs on ∩ within budget ∩ not hidden by a store limit. */
  select(options: SelectOptions = {}): ToolDefinition[] {
    const allowed = options.allowed === undefined ? undefined : new Set(options.allowed);
    const packs = options.packs === undefined ? undefined : new Set(options.packs);
    return this.list().filter(
      (t) =>
        (allowed === undefined || allowed.has(t.name)) &&
        (packs === undefined || packs.has(t.pack)) &&
        (options.maxCost === undefined || t.cost <= options.maxCost) &&
        !(options.storeScoped === true && t.storeScope === 'hidden'),
    );
  }
}

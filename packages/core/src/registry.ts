// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import type { Platform } from './commerce/connection.ts';
import { STORE_SCOPES, type ToolDefinition } from './tool.ts';
import { APPROVAL_SENTENCE } from './writes/common.ts';

const NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const PACK_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Input property names that look like secrets: secrets are never tool arguments. */
export const SECRET_FIELD_RE: RegExp =
  /token|api[_-]?key|apikey|password|passwd|secret|authorization|cookie|session|credential|(?:private|consumer|access|encryption|license)[_-]?key|protect[_-]?code|^confirmation$|signature|\botp\b/i;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

/** What is known of an extension without its operations. */
export interface ExtensionInfo {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  /** Of the whole manifest: `sha256:...`. */
  readonly digest: string;
  /** Modules that suggest it for a store. */
  readonly modules: readonly string[];
  /** Where it works (ADR-0022). */
  readonly platforms: readonly Platform[];
  /** Present when it is a code extension (ADR-0024): it runs in this server. */
  readonly code?: true;
}

/** What a connection switches on. */
export interface Switches {
  /** Absent: the default ones. */
  readonly packs?: readonly string[];
  readonly extensions?: readonly string[];
}

/** A group of tools that a project switches on or off (ADR-0003). Built in here, or one per extension. */
export interface Pack {
  /** kebab-case and unique: an extension cannot take the id of a built-in pack. */
  readonly id: string;
  readonly title: string;
  /** On when a connection does not say which packs it wants. */
  readonly byDefault: boolean;
  /** Present when it is an extension: then a connection must name it. */
  readonly extension?: ExtensionInfo;
  readonly tools: readonly ToolDefinition[];
}

/** Always on. */
export const CORE_PACK = 'core';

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

/** The most a tool list may take: it is sent to the model on every turn, about 15,000 tokens at this size. */
export const MAX_CATALOGUE_CHARS = 60_000;

/** Characters that these tools add to the tool list, which a client sends to its model on every turn. */
export function catalogueSize(tools: readonly ToolDefinition[]): number {
  return tools.reduce(
    (n, t) =>
      n +
      JSON.stringify({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: knownSchema(t),
      }).length,
    0,
  );
}

const schemas = new WeakMap<object, Readonly<Record<string, unknown>>>();
/**
 * The same, made once for each input: a registry is built for every mix of extensions, and making the schemas of the
 * built-in tools takes most of that time. Only for reading.
 */
function knownSchema(def: Pick<ToolDefinition, 'inputSchema'>): Readonly<Record<string, unknown>> {
  let schema = schemas.get(def.inputSchema);
  if (schema === undefined) {
    schema = inputJsonSchema(def);
    schemas.set(def.inputSchema, schema);
  }
  return schema;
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
  readonly #packs = new Map<string, Pack>();

  registerPack(pack: Pack): this {
    const fail = (what: string): never => {
      throw new RegistryError(`Pack "${pack.id}" ${what}.`);
    };
    if (!PACK_RE.test(pack.id) || pack.id.length > 40)
      fail('needs an id in kebab-case, at most 40 characters');
    if (this.#packs.has(pack.id)) fail('is registered twice');
    if (pack.title.trim() === '' || pack.title.length > 60) fail('needs a title of at most 60 characters');
    if (pack.tools.length === 0) fail('has no tools');
    const stray = pack.tools.find((t) => t.pack !== pack.id);
    if (stray !== undefined) fail(`holds "${stray.name}", which says it belongs to another pack`);
    const before = new Set(this.#tools.keys());
    try {
      for (const tool of pack.tools) this.register(tool);
    } catch (error) {
      // All of it or nothing.
      for (const name of this.#tools.keys()) if (!before.has(name)) this.#tools.delete(name);
      throw error;
    }
    this.#packs.set(pack.id, pack);
    return this;
  }

  packs(): Pack[] {
    return [...this.#packs.values()];
  }

  pack(id: string): Pack | undefined {
    return this.#packs.get(id);
  }

  /** Whether a connection has a pack or an extension switched on. */
  packOn(id: string, wanted: Switches): boolean {
    if (id === CORE_PACK) return true;
    const pack = this.#packs.get(id);
    if (pack?.extension !== undefined) return wanted.extensions?.includes(id) === true;
    return wanted.packs === undefined ? pack?.byDefault === true : wanted.packs.includes(id);
  }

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
    if (def.kind === 'read') {
      if (def.write !== undefined || def.needs?.some((op) => 'write' in op))
        fail('is a read tool, so it cannot change anything');
    } else if (def.kind === 'write' || def.kind === 'destructive') this.#checkWrite(def, fail);
    else fail(`has an unknown kind "${String(def.kind)}"`);
    if (!PACK_RE.test(def.pack)) fail('needs a pack id in kebab-case');
    if (!(STORE_SCOPES as readonly string[]).includes(def.storeScope))
      fail(`needs a storeScope: ${STORE_SCOPES.join(', ')}`);
    if (!Number.isInteger(def.cost) || def.cost < 0)
      fail('needs a cost: a non-negative integer of upstream requests');
    if (def.limitedCost !== undefined && !Number.isInteger(def.limitedCost))
      fail('needs a limitedCost that is a whole number');
    const secretLike = [...collectPropertyNames(knownSchema(def))].filter((n) => SECRET_FIELD_RE.test(n));
    if (secretLike.length > 0)
      fail(`has secret-like field(s) ${secretLike.join(', ')}: secrets are never tool arguments`);
    this.#tools.set(def.name, def);
    return this;
  }

  /** A write tool comes with the whole pipeline (ADR-0023). */
  #checkWrite(def: ToolDefinition, fail: (what: string) => never): void {
    const { write } = def;
    if (write === undefined) {
      fail('changes a store, so it needs a write spec');
      return;
    }
    const writes = def.needs?.filter((op) => 'write' in op).length ?? 0;
    if (write.alternatives === true ? writes < 2 : writes !== 1)
      fail(
        write.alternatives === true
          ? 'needs at least two write operations to choose from'
          : 'must need exactly one write operation',
      );
    if (def.cost !== write.planCost + 1 + write.readBackCost)
      fail('needs a cost of what it reads, the one write and what it reads back');
    if (def.storeScope !== 'check' && def.storeScope !== 'hidden')
      fail('changes a store, so its storeScope must be check or hidden');
    if (!('approval_id' in def.inputSchema.shape)) fail('needs the argument approval_id');
    if (!def.description.includes(APPROVAL_SENTENCE)) fail('must say that a person approves');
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
        (options.maxCost === undefined ||
          (options.storeScoped === true ? (t.limitedCost ?? t.cost) : t.cost) <= options.maxCost) &&
        !(options.storeScoped === true && t.storeScope === 'hidden'),
    );
  }
}

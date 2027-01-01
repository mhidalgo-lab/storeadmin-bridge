// SPDX-License-Identifier: Apache-2.0
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { WriteOperation } from './commerce/write-operation.ts';
import type { ToolContext } from './context.ts';
import type { Operation } from './extensions/manifest.ts';
import type { WriteSpec } from './writes/types.ts';

/**
 * `write` and `destructive` (what cannot be taken back) propose a change that a person approves (ADR-0023). They are
 * made with `defineStoreWriteTool`.
 */
export type ToolKind = 'read' | 'write' | 'destructive';

/**
 * How a tool honours a person's limit to some websites or store views (ADR-0003):
 * - `filter`: its results are narrowed to them, others are refused before any request;
 * - `check`: a single record whose store is verified after the response; a mismatch answers "not found";
 * - `global`: the same for every store;
 * - `hidden`: cannot be narrowed, so it is not offered to a person with a limit.
 */
export const STORE_SCOPES = ['filter', 'check', 'global', 'hidden'] as const;
export type StoreScope = (typeof STORE_SCOPES)[number];

export type InputSchema = z.ZodObject<z.ZodRawShape>;

/** What a handler returns; the server turns it into an MCP `CallToolResult`. */
export interface ToolOutput<O = unknown> {
  /** Summary and data blocks; upstream text inside them is enveloped by `shapeResult`. */
  readonly text: string;
  /** Structured result (`structuredContent`). */
  readonly structured?: O;
  /** `_meta["storeadmin-bridge/result"]`. */
  readonly meta?: Record<string, unknown>;
}

export interface ToolDefinition<I extends InputSchema = InputSchema, O = unknown> {
  /** `snake_case`, unique, stable: renaming a released tool is a breaking change. */
  readonly name: string;
  readonly title: string;
  /** Written for agents: what it is for, and which neighbour it is not. */
  readonly description: string;
  readonly kind: ToolKind;
  /** The pack (or, from phase 2, the extension) it belongs to: what a project switches on or off (ADR-0003). */
  readonly pack: string;
  /** Required: the registry refuses a tool without one. */
  readonly storeScope: StoreScope;
  /** Worst-case upstream requests per call, retries excluded (each retry spends the call budget too). */
  readonly cost: number;
  /** The same for a person limited to some stores, who pays for reading what they may see. Default: `cost`. */
  readonly limitedCost?: number;
  /** It can take long: a client that asks may run it as a task (ADR-0030). Only for a tool that reads. */
  readonly task?: true;
  /** What the store must offer for this tool to be listed (ADR-0013). Absent: it needs no store. */
  readonly needs?: ReadonlyArray<Operation | WriteOperation>;
  readonly inputSchema: I;
  /** Present exactly when `kind` is not `read`: then the write runner runs the tool, and `handler` only refuses. */
  readonly write?: WriteSpec;
  readonly handler: (input: z.infer<I>, ctx: ToolContext) => Promise<ToolOutput<O>>;
}

/** Keeps input types inferred at the definition site. */
export function defineTool<I extends InputSchema, O = unknown>(def: ToolDefinition<I, O>): ToolDefinition {
  return def as unknown as ToolDefinition;
}

/** Derived from the kind, never written by hand. Hints most clients ignore: safety never depends on them. */
export function annotationsFor(def: Pick<ToolDefinition, 'kind' | 'title'>): ToolAnnotations {
  return {
    title: def.title,
    readOnlyHint: def.kind === 'read',
    destructiveHint: def.kind === 'destructive',
    idempotentHint: def.kind === 'read',
    openWorldHint: true,
  };
}

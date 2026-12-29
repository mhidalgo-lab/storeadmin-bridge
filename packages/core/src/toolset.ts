// SPDX-License-Identifier: Apache-2.0
// Which tools exist for this host right now (ADR-0003, ADR-0013): the pack is on for a connection, and its store has
// what the tool needs. With several connections a tool is listed when it works on one of them, and checked again for
// the connection of each call.
import type { Connection } from './commerce/connection.ts';
import { canConnect, hasOperation, type Profiles } from './commerce/profile.ts';
import type { Stores } from './commerce/stores.ts';
import { ErrorCode, SabError } from './errors.ts';
import type { ToolRegistry } from './registry.ts';
import type { ToolDefinition } from './tool.ts';

/** Why a tool cannot be used on a connection. */
export type Missing = 'pack-off' | 'not-in-store' | 'not-supported';

export interface ToolsetOptions {
  readonly registry: ToolRegistry;
  readonly stores: Stores;
  readonly profiles?: Profiles;
  /** Tools that may need more requests than one call has are not offered. */
  readonly maxCost: number;
}

export class Toolset {
  readonly #o: ToolsetOptions;

  constructor(options: ToolsetOptions) {
    this.#o = options;
  }

  get profiles(): Profiles | undefined {
    return this.#o.profiles;
  }

  packOn(pack: string, connection: Connection): boolean {
    return this.#o.registry.packOn(pack, connection.packs);
  }

  /** Every tool that could be offered while this host runs: those of packs that are on somewhere. */
  possible(): ToolDefinition[] {
    const { connections } = this.#o.stores;
    return this.#o.registry
      .select({ maxCost: this.#o.maxCost })
      .filter(
        (t) => t.needs === undefined || connections.some((c) => this.#o.registry.packOn(t.pack, c.packs)),
      );
  }

  /** Those of them that work on some connection, as far as is known. */
  offered(): ToolDefinition[] {
    const { connections } = this.#o.stores;
    return this.possible().filter(
      (t) => t.needs === undefined || connections.some((c) => this.missing(t, c) === undefined),
    );
  }

  missing(tool: ToolDefinition, connection: Connection): Missing | undefined {
    if (tool.needs === undefined) return undefined;
    if (!canConnect(connection)) return 'not-supported';
    if (!this.#o.registry.packOn(tool.pack, connection.packs)) return 'pack-off';
    const profile = this.#o.profiles?.get(connection.name);
    return tool.needs.every((op) => hasOperation(profile, op)) ? undefined : 'not-in-store';
  }

  /** Before a call reaches a store. */
  check(tool: ToolDefinition, connection: Connection): void {
    const why = this.missing(tool, connection);
    if (why === undefined || why === 'not-supported') return;
    throw why === 'pack-off'
      ? new SabError(
          ErrorCode.NotSupported,
          `This tool is switched off for the connection "${connection.name}".`,
          {
            hint: `Its pack is "${tool.pack}": add it to the packs of the connection.`,
          },
        )
      : new SabError(
          ErrorCode.NotSupported,
          `The store of "${connection.name}" does not offer what this tool needs.`,
          {
            hint: 'The credential has no permission for it, or the version or modules of the store do not have it. After a change there, call whoami with refresh.',
          },
        );
  }

  /** The tools of packs that are on, but that this store cannot run. */
  unavailable(connection: Connection): string[] {
    return this.possible()
      .filter((t) => this.missing(t, connection) === 'not-in-store')
      .map((t) => t.name);
  }
}

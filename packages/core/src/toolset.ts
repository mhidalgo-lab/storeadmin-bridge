// SPDX-License-Identifier: Apache-2.0
// Which tools exist for this host right now (ADR-0003, ADR-0013): the pack is on for a connection, and its store has
// what the tool needs. With several connections a tool is listed when it works on one of them, and checked again for
// the connection of each call.

import { type Connection, connectionKey, writesTo } from './commerce/connection.ts';
import { onPlatform } from './commerce/platform.ts';
import { canConnect, hasModule, hasOperation, type Profiles } from './commerce/profile.ts';
import type { Stores } from './commerce/stores.ts';
import { ErrorCode, SabError } from './errors.ts';
import type { ExtensionInfo, Pack, ToolRegistry } from './registry.ts';
import { CORE_PACK } from './registry.ts';
import type { ToolDefinition } from './tool.ts';
import { writesOff } from './writes/errors.ts';

/** Why a tool cannot be used on a connection. */
export type Missing =
  | 'pack-off'
  | 'other-platform'
  | 'not-in-store'
  | 'not-supported'
  | 'not-granted'
  | 'writes-off';

/** Every operation the tool needs, and of write operations that are alternatives at least one. */
function meets(
  tool: ToolDefinition,
  has: (op: NonNullable<ToolDefinition['needs']>[number]) => boolean,
): boolean {
  const needs = tool.needs ?? [];
  if (tool.write?.alternatives !== true) return needs.every(has);
  return needs.every((op) => 'write' in op || has(op)) && needs.some((op) => 'write' in op && has(op));
}

/** A tool that cannot be narrowed is not for a person with a limit (ADR-0017). */
const hiddenFrom = (tool: ToolDefinition, connection: Connection): boolean =>
  connection.storeLimit !== undefined && tool.storeScope === 'hidden';

export interface ToolsetOptions {
  readonly registry: ToolRegistry;
  readonly stores: Stores;
  readonly profiles?: Profiles;
  /** Extensions that a person could switch on, those of the registry or not. */
  readonly available?: readonly ExtensionInfo[];
  /** Tools that may need more requests than one call has are not offered. */
  readonly maxCost: number;
  /** Extensions that are on for the connections and have no tools, with the reason in our words. */
  readonly leftOut?: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

export const toolNotGranted = (): SabError =>
  new SabError(
    ErrorCode.StoreNotGranted,
    'This tool is not available to a person limited to some websites or store views.',
  );

export class Toolset {
  readonly #o: ToolsetOptions;

  constructor(options: ToolsetOptions) {
    this.#o = options;
  }

  get leftOut(): ReadonlyArray<{ readonly id: string; readonly reason: string }> {
    return this.#o.leftOut ?? [];
  }

  get profiles(): Profiles | undefined {
    return this.#o.profiles;
  }

  packOn(pack: string, connection: Connection): boolean {
    return this.#o.registry.packOn(pack, connection);
  }

  /** Every tool that could be offered while this host runs: those of packs that are on somewhere. */
  possible(): ToolDefinition[] {
    const { connections } = this.#o.stores;
    return this.#o.registry
      .select({ maxCost: this.#o.maxCost })
      .filter((t) => t.needs === undefined || connections.some((c) => this.#possibleOn(t, c)));
  }

  /** Whether a tool that changes something may do so here (ADR-0023). True for one that only reads. */
  #writesOn(tool: ToolDefinition, c: Connection): boolean {
    if (tool.kind === 'read') return true;
    if (!writesTo(c)) return false;
    return (
      this.#o.registry.pack(tool.pack)?.extension === undefined ||
      c.writes?.extensions?.includes(tool.pack) === true
    );
  }

  #possibleOn(tool: ToolDefinition, c: Connection): boolean {
    if (!this.#o.registry.packOn(tool.pack, c) || hiddenFrom(tool, c) || !this.#writesOn(tool, c))
      return false;
    return c.storeLimit === undefined || (tool.limitedCost ?? tool.cost) <= this.#o.maxCost;
  }

  /** These names without those of tools that nobody here may use. */
  granted(names: readonly string[]): string[] {
    const { connections } = this.#o.stores;
    const known = new Map(this.#o.registry.list().map((t) => [t.name, t]));
    return names.filter((n) => {
      const tool = known.get(n);
      return tool?.storeScope !== 'hidden' || connections.some((c) => !hiddenFrom(tool, c));
    });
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
    if (hiddenFrom(tool, connection)) return 'not-granted';
    // Whoever has not signed in yet sees the tools: calling one says where to do it.
    if (!canConnect(connection) && !(connection.personal === true && connection.credential === undefined))
      return 'not-supported';
    if (!this.#o.registry.packOn(tool.pack, connection)) return 'pack-off';
    if (!this.#writesOn(tool, connection)) return 'writes-off';
    if (!meets(tool, (op) => onPlatform(op, connection.platform))) return 'other-platform';
    const profile = this.#o.profiles?.get(connectionKey(connection));
    // A store lists its REST paths but not its GraphQL queries: for those the modules decide.
    const modules = this.#o.registry.pack(tool.pack)?.extension?.modules ?? [];
    const noModule = modules.length > 0 && modules.every((m) => hasModule(profile, m) === false);
    return meets(tool, (op) => hasOperation(profile, op) && (!('graphql' in op) || !noModule))
      ? undefined
      : 'not-in-store';
  }

  /** Before a call reaches a store. */
  check(tool: ToolDefinition, connection: Connection): void {
    const why = this.missing(tool, connection);
    if (why === undefined || why === 'not-supported') return;
    if (why === 'not-granted') throw toolNotGranted();
    if (why === 'writes-off') throw writesOff(connection.name);
    if (why === 'other-platform')
      throw new SabError(
        ErrorCode.NotSupported,
        `This tool does not work on the platform of "${connection.name}".`,
        { hint: this.#because(tool.pack, connection) },
      );
    throw why === 'pack-off'
      ? new SabError(
          ErrorCode.NotSupported,
          `This tool is switched off for the connection "${connection.name}".`,
          {
            hint:
              this.#o.registry.pack(tool.pack)?.extension === undefined
                ? `Its pack is "${tool.pack}": add it to the packs of the connection.`
                : `It belongs to the extension "${tool.pack}": add it to the extensions of the connection.`,
          },
        )
      : new SabError(
          ErrorCode.NotSupported,
          `The store of "${connection.name}" does not offer what this tool needs.`,
          {
            hint: `${this.#because(tool.pack, connection)} After a change there, call whoami with refresh.`,
          },
        );
  }

  /** The likely reason why the store lacks something: its list of modules is complete, whatever the permissions. */
  #because(pack: string, connection: Connection): string {
    const of = this.#o.registry.pack(pack);
    const { platform } = connection;
    if (of?.tools.some((t) => t.needs?.some((op) => !onPlatform(op, platform))))
      return platform === 'saas'
        ? `Adobe Commerce as a Cloud Service does not have what ${of.extension === undefined ? 'the pack' : 'the extension'} "${pack}" reads.`
        : `${of.extension === undefined ? 'The pack' : 'The extension'} "${pack}" is only for Adobe Commerce as a Cloud Service.`;
    const modules = of?.extension?.modules ?? [];
    const profile = this.#o.profiles?.get(connectionKey(connection));
    const has = modules.map((m) => hasModule(profile, m));
    if (modules.length > 0 && has.every((h) => h === false))
      return `The store does not have the module ${modules.join(' or ')}.`;
    if (has.some((h) => h === true))
      return 'The store has the module, so the credential has no permission for it, or the module has another version.';
    return 'The credential has no permission for it, or the version or modules of the store do not have it.';
  }

  /** The extensions that are on for a connection, with the tools its store cannot run and the likely reason. */
  extensions(connection: Connection): ReadonlyArray<
    ExtensionInfo & {
      readonly unavailable: readonly string[];
      readonly reason?: string;
      /** Present when it can change the store: whether that is allowed here. */
      readonly writes?: 'allowed' | 'off';
    }
  > {
    return this.#o.registry.packs().flatMap((p) => {
      if (p.extension === undefined || !this.packOn(p.id, connection)) return [];
      const unavailable = p.tools.filter((t) => this.#cannotRun(t, connection)).map((t) => t.name);
      const write = p.tools.find((t) => t.kind !== 'read');
      return [
        {
          ...p.extension,
          unavailable,
          ...(unavailable.length === 0 ? {} : { reason: this.#because(p.id, connection) }),
          ...(write === undefined ? {} : { writes: this.#writesOn(write, connection) ? 'allowed' : 'off' }),
        },
      ];
    });
  }

  /** Extensions that are off although the store has one of their modules. */
  suggested(connection: Connection): ReadonlyArray<ExtensionInfo & { readonly found: readonly string[] }> {
    const profile = this.#o.profiles?.get(connectionKey(connection));
    return (this.#o.available ?? []).flatMap((e) => {
      const found = e.modules.filter((m) => hasModule(profile, m) === true);
      const fits = e.platforms.includes(connection.platform);
      return found.length === 0 || !fits || connection.extensions?.includes(e.id) ? [] : [{ ...e, found }];
    });
  }

  /** Built-in packs that are off and that this store could use, as far as is known (ADR-0021). */
  packsOff(connection: Connection): Pack[] {
    const profile = this.#o.profiles?.get(connectionKey(connection));
    // The Cloud Service lists no endpoints: there the platform decides, once a look has worked.
    if (connection.platform === 'saas' ? profile?.modules === undefined : profile?.reads === undefined)
      return [];
    return this.#o.registry
      .packs()
      .filter(
        (p) =>
          p.extension === undefined &&
          !this.packOn(p.id, connection) &&
          p.tools.some(
            (t) =>
              !hiddenFrom(t, connection) &&
              this.#writesOn(t, connection) &&
              meets(t, (op) => onPlatform(op, connection.platform) && hasOperation(profile, op)),
          ),
      );
  }

  /** The built-in packs that are on. */
  packsOn(connection: Connection): string[] {
    return this.#o.registry
      .packs()
      .filter((p) => p.extension === undefined && p.id !== CORE_PACK && this.packOn(p.id, connection))
      .map((p) => p.id);
  }

  #cannotRun(tool: ToolDefinition, connection: Connection): boolean {
    const why = this.missing(tool, connection);
    return why === 'not-in-store' || why === 'other-platform';
  }

  /** The tools of packs that are on, but that this store cannot run. */
  unavailable(connection: Connection): string[] {
    return this.possible()
      .filter((t) => this.#cannotRun(t, connection))
      .map((t) => t.name);
  }
}

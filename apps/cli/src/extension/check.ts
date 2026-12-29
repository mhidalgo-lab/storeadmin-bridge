// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension check <file or id> [connection]`: everything a person should see before switching an
// extension on: what is wrong, what it can reach, what it tells the model, and its digest.
import {
  builtInRegistry,
  catalogueSize,
  createLogger,
  type Extension,
  type ExtensionCheck,
  extensionPack,
  type FetchLike,
  servedDescription,
  servedName,
  toolArguments,
} from '@storeadmin-bridge/core';
import { ConfigError, type Env, loadConfig } from '../config.ts';
import type { Io } from '../main.ts';
import { createHost } from '../stdio.ts';
import { BUNDLED, bundledFile, readExtension } from './load.ts';
import { probeExtension } from './probe.ts';

export interface ExtensionDeps {
  readonly env: Env;
  readonly io: Io;
  readonly fetch?: FetchLike;
}

/** The manifest at a path, or one that comes with the package. */
export const openExtension = (target: string): Promise<ExtensionCheck> =>
  readExtension((BUNDLED as readonly string[]).includes(target) ? bundledFile(target) : target);

function describe({ manifest: m, digest }: Extension, io: Io): void {
  io.out(`${m.id} ${m.version}: ${m.title}`);
  io.out(`${digest}`);
  if (m.requires !== undefined) io.out(`For ${m.requires.modules.join(', ')}`);
  io.out('\nReads:');
  for (const [name, op] of Object.entries(m.operations))
    io.out(`  ${name}: ${'rest' in op ? op.rest : op.graphql.replace(/\s+/g, ' ')}`);
  io.out('\nTools, as the model sees them:');
  for (const [name, t] of Object.entries(m.tools)) {
    const op = m.operations[t.operation];
    const args = op === undefined ? [] : [...toolArguments(op)].map(([k, a]) => (a.required ? k : `[${k}]`));
    const scope =
      typeof t.storeScope === 'string' ? t.storeScope : Object.entries(t.storeScope)[0]?.join(' ');
    io.out(`  ${servedName(m.id, name)}(${args.join(', ')})`);
    io.out(`    ${t.title}. ${servedDescription(m, t.description).replace(/\s+/g, ' ')}`);
    io.out(`    shows: ${t.fields.join(', ')}`);
    if (t.personalData?.length) io.out(`    customer data: ${t.personalData.join(', ')}`);
    io.out(`    store scope: ${scope}`);
  }
}

export async function check(args: readonly string[], { env, io, fetch }: ExtensionDeps): Promise<number> {
  const [target, connectionName] = args as [string, string | undefined];
  const { extension, errors, warnings } = await openExtension(target);
  for (const e of errors) io.err(`error    ${e}`);
  for (const w of warnings) io.out(`warning  ${w}`);
  if (extension === undefined) return 1;
  let pack: ReturnType<typeof extensionPack>;
  describe(extension, io);
  try {
    pack = extensionPack(extension);
    // Finds a name that is taken.
    builtInRegistry().registerPack(pack);
  } catch (error) {
    io.err(`error    ${(error as Error).message}`);
    return 1;
  }
  io.out(
    `\nAdds ${pack.tools.length} tool(s), ${catalogueSize(pack.tools)} characters to every conversation.`,
  );
  if (connectionName === undefined) return 0;

  try {
    const config = loadConfig(env);
    const connection = config.connections.find((c) => c.name === connectionName);
    if (connection === undefined) {
      io.err(
        `There is no such connection. Connections: ${config.connections.map((c) => c.name).join(', ')}.`,
      );
      return 2;
    }
    const host = createHost(config, env, createLogger({ level: 'error' }), { ...(fetch ? { fetch } : {}) });
    await host.profiles.refresh(connection.name);
    let problems = 0;
    io.out(`\nOn ${connection.name}:`);
    await probeExtension(host, connection, extension, (mark, text) => {
      if (mark === 'problem') problems++;
      io.out(`  ${mark.padEnd(8)}${text}`);
    });
    return problems === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(error.message);
    return 2;
  }
}

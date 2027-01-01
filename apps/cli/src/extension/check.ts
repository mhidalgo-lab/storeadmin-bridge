// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension check <file or id> [connection]`: everything a person should see before switching an
// extension on: what is wrong, what it can reach, what it tells the model, and its digest.
import {
  ACCESS,
  argumentPlan,
  builtInRegistry,
  type Connection,
  catalogueSize,
  codeExtensionPack,
  createLogger,
  ErrorCode,
  type Extension,
  type ExtensionCheck,
  extensionPack,
  type FetchLike,
  forTerminal,
  isSabError,
  isWrite,
  labelName,
  type ManifestOperation,
  runOperation,
  servedDescription,
  servedName,
  shownName,
} from '@storeadmin-bridge/core';
import { ConfigError, type Env, loadConfig, splitPin } from '../config.ts';
import { explain } from '../doctor.ts';
import type { Io } from '../main.ts';
import { createHost, type Host } from '../stdio.ts';
import { describeCode } from './describe-code.ts';
import { BUNDLED, bundledFile, readExtension } from './load.ts';
import { probeExtension } from './probe.ts';
import { openTarget } from './target.ts';

export interface ExtensionDeps {
  readonly env: Env;
  readonly io: Io;
  readonly fetch?: FetchLike;
}

/** The manifest at a path, or one that comes with the package; a pin after it, as in the configuration, is compared. */
export async function openExtension(target: string): Promise<ExtensionCheck> {
  const { name, digest } = splitPin(target);
  const read = await readExtension((BUNDLED as readonly string[]).includes(name) ? bundledFile(name) : name);
  if (digest === undefined || read.extension === undefined || read.extension.digest === digest) return read;
  return {
    errors: [`manifest: it is not the pinned version: its digest is ${read.extension.digest}`],
    warnings: read.warnings,
  };
}

/** How an operation is asked and read, where the manifest says more than its path. */
export function details(op: ManifestOperation): string[] {
  const filled = Object.entries(op.params ?? {}).flatMap(([k, p]) => ('use' in p ? [`${k} (${p.use})`] : []));
  const a = op.answer;
  const answer = [
    ...(a?.format === 'json-string' ? ['JSON inside a string'] : []),
    ...(a?.rows === undefined ? [] : [`rows in ${a.rows}`]),
    ...(a?.keyed ? ['rows keyed by name'] : []),
    ...(a?.total === undefined ? [] : [`total in ${a.total}`]),
    ...(a?.error === undefined ? [] : [`failure in ${a.error}, shown as it comes`]),
  ];
  return [
    ...(filled.length === 0 ? [] : [`filled in by the server: ${filled.join(', ')}`]),
    ...(answer.length === 0 ? [] : [`answer: ${answer.join(', ')}`]),
  ];
}

/** What the model reads about the arguments, and what they are called in the request. */
const aboutArguments = (op: ManifestOperation): string[] =>
  [...argumentPlan(op)].flatMap(([name, a]) => {
    if (a.target === 'paging') return [];
    const sent = 'param' in a.target ? a.target.param : undefined;
    const parts = [
      ...(sent === undefined || sent === name ? [] : [`sent as ${sent}.`]),
      ...(a.enum === undefined ? [] : [`One of ${a.enum.join(', ')}.`]),
      ...(a.description === undefined ? [] : [a.description]),
    ];
    return parts.length === 0 ? [] : [`${name}: ${parts.join(' ')}`];
  });

/** Every change the extension can make: the request, every key it can send and where its value comes from. */
function describeWrites(m: Extension['manifest'], io: Io): void {
  const writes = Object.entries(m.tools).filter(([, t]) => t.write !== undefined);
  if (writes.length === 0) return;
  io.out('\n!! THIS EXTENSION CAN CHANGE THE STORE, where its writes are allowed:');
  for (const [name, t] of writes) {
    const op = m.operations[t.operation];
    const w = t.write;
    if (op === undefined || !('rest' in op) || w === undefined) continue;
    io.out(`  ${servedName(m.id, name)}: ${op.rest}`);
    for (const [path, f] of Object.entries(op.body ?? {}))
      io.out(
        `    sends ${path}: ${'value' in f ? `always ${JSON.stringify(f.value)}` : `the argument ${f.argument ?? shownName(path)}${f.optional ? ', when given' : ''}`}`,
      );
    for (const line of details(op)) io.out(`    ${line}`);
    io.out(
      `    applies to: ${w.scope === 'all' ? 'the whole store' : 'the store view of the argument store_view'}`,
    );
    const compared = Object.entries(w.compare ?? {}).map(([path, field]) => `${path} against ${field}`);
    io.out(
      w.before === undefined
        ? '    shows NO present state before the change'
        : `    shows before: ${t.fields.join(', ')}, read with ${w.before}${compared.length === 0 ? '' : ` (${compared.join(', ')})`}`,
    );
    for (const c of w.confirm ?? [])
      io.out(`    box of its own${c.when === undefined ? '' : ` when ${c.when} is true`}: ${c.title}`);
    if (w.irreversible) io.out('    cannot be taken back: box of its own');
  }
  io.out('  A person approves each change. A server never sends one by itself.');
}

export function describe({ manifest: m, digest }: Extension, io: Io): void {
  io.out(`${m.id} ${m.version}: ${m.title}`);
  io.out(`${digest}`);
  if (m.requires !== undefined) io.out(`For ${m.requires.modules.join(', ')}`);
  describeWrites(m, io);
  io.out('\nReads:');
  for (const [name, op] of Object.entries(m.operations)) {
    if (isWrite(op)) continue;
    io.out(`  ${name}: ${'rest' in op ? op.rest : op.graphql.replace(/\s+/g, ' ')}`);
    for (const line of details(op)) io.out(`    ${line}`);
  }
  const lookups = Object.entries(m.lookups ?? {});
  if (lookups.length > 0) io.out('\nLabels, shown even where customer data is off:');
  for (const [field, l] of lookups)
    io.out(`  ${labelName(field)}: ${l.label} of ${l.operation}, where ${l.key} is ${field}`);
  io.out('\nTools, as the model sees them:');
  for (const [name, t] of Object.entries(m.tools)) {
    const op = m.operations[t.operation];
    const args = op === undefined ? [] : [...argumentPlan(op)].map(([k, a]) => (a.required ? k : `[${k}]`));
    const scope =
      typeof t.storeScope === 'string' ? t.storeScope : Object.entries(t.storeScope)[0]?.join(' ');
    io.out(`  ${servedName(m.id, name)}(${args.join(', ')})`);
    io.out(`    ${t.title}. ${servedDescription(m, t.description).replace(/\s+/g, ' ')}`);
    for (const line of op === undefined ? [] : aboutArguments(op)) io.out(`    ${line}`);
    const labels = t.fields.filter((f) => Object.hasOwn(m.lookups ?? {}, f)).map(labelName);
    if (t.write !== undefined) io.out('    changes the store: see above');
    else io.out(`    shows: ${[...t.fields, ...labels].join(', ')}`);
    if (t.personalData?.length) io.out(`    customer data: ${t.personalData.join(', ')}`);
    io.out(`    store scope: ${scope}`);
  }
}

/** Why nothing can be asked of the store, or undefined when it answers. */
async function unreachable(host: Host, connection: Connection): Promise<string | undefined> {
  const access = ACCESS.find((a) => a.pack === 'core');
  if (access === undefined) return undefined;
  try {
    const session = host.contextFor().stores.session(connection.name);
    await runOperation(host.contextFor(), session, access.op, access.input);
    return undefined;
  } catch (error) {
    if (!isSabError(error)) throw error;
    const answers: readonly string[] = [
      ErrorCode.NotFound,
      ErrorCode.NotSupported,
      ErrorCode.UpstreamForbidden,
    ];
    return answers.includes(error.code) ? undefined : explain(error);
  }
}

export async function check(
  args: readonly string[],
  { env, io: terminal, fetch }: ExtensionDeps,
  runCode = false,
): Promise<number> {
  // The manifest may be hostile, and this output is how a person finds out.
  const io: Io = { out: (t) => terminal.out(forTerminal(t)), err: (t) => terminal.err(forTerminal(t)) };
  const [target, connectionName] = args as [string, string | undefined];
  const code = await openTarget(target, runCode);
  const { extension, errors, warnings } = code ?? (await openExtension(target));
  for (const e of errors) io.err(`error    ${e}`);
  for (const w of warnings) io.out(`warning  ${w}`);
  if (extension === undefined) return 1;
  let pack: ReturnType<typeof extensionPack>;
  if ('manifest' in extension) describe(extension, io);
  else describeCode(extension, io);
  try {
    pack = 'manifest' in extension ? extensionPack(extension) : codeExtensionPack(extension);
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
        config.connections.length === 0
          ? 'No store is configured: see docs/guide/getting-started.md.'
          : `There is no such connection. Connections: ${config.connections.map((c) => c.name).join(', ')}.`,
      );
      return 2;
    }
    const host = createHost(config, env, createLogger({ level: 'error' }), { ...(fetch ? { fetch } : {}) });
    io.out(`\nOn ${connection.name}:`);
    const down = await unreachable(host, connection);
    if (down !== undefined) {
      io.out(`  problem ${down}`);
      return 1;
    }
    await host.profiles.refresh(connection.name);
    let problems = 0;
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

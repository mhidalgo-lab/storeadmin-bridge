// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge admin`: manages a team server, on its database (local) or through its admin API (remote).
// `init` and `key` work on this machine only.
import {
  generateMasterKey,
  ROTATION_STATUS_KEY,
  rotateCredentials,
  rotationStatus,
} from '@storeadmin-bridge/auth';
import { createLogger, forTerminal } from '@storeadmin-bridge/core';
import { bootstrapOwner } from '@storeadmin-bridge/http-app';
import { ConfigError, type Env, present } from '../config.ts';
import type { Io } from '../main.ts';
import { openRuntime, type Runtime } from '../serve/boot.ts';
import { parseServeEnv, SERVE_ENV_KEYS } from '../serve/env.ts';
import {
  type FlagSpec,
  type Parsed,
  parseFlags,
  rejectSecretFlags,
  SECRET_HELP,
  UsageError,
} from './args.ts';
import { COMMANDS, type Command } from './commands.ts';
import { oneLine } from './output.ts';
import type { TtyLike } from './secret.ts';
import { ApiFailure, openLocal, openRemote } from './transport.ts';

export interface AdminDeps {
  readonly env: Env;
  readonly io: Io;
}

/** The options of the commands that run on this machine only: part of the public contract (ADR-0033). */
export const LOCAL_COMMAND_FLAGS = {
  init: { name: 'string', email: 'string', 'token-only': 'boolean' },
  'key generate': { version: 'number' },
  'key rotate': {},
} as const satisfies Readonly<Record<string, FlagSpec>>;

const LOCAL_COMMANDS = [
  'init --name <name> --email <email> [--token-only]   Make the first owner and print their admin token',
  'key generate [--version <n>]                        Print a new master key',
  'key rotate                                          Wrap every secret with the current master key',
];

export const adminUsage = (): string => `Usage: storeadmin-bridge admin <command>

On the server, with SAB_DATABASE and SAB_MASTER_KEY:
${LOCAL_COMMANDS.map((l) => `  ${l}`).join('\n')}

There, or from anywhere with SAB_ADMIN_URL and SAB_ADMIN_TOKEN:
${COMMANDS.map((c) => `  ${c.words} ${c.usage}`.trimEnd()).join('\n')}

--json prints JSON. --local or --remote says which to use when both are configured.
${SECRET_HELP}
--secret-env takes one variable name; for an integration (--kind oauth) it takes a prefix, and reads
<prefix>_CONSUMER_KEY, _CONSUMER_SECRET, _ACCESS_TOKEN and _ACCESS_TOKEN_SECRET. With --secret-stdin, type or pipe
the four values in that order, one a line.`;

/** The settings of `serve`, which need no public address here. Names of the remote target are not settings. */
async function openDatabase(env: Env, io: Io, loadCode = false): Promise<Runtime> {
  const own: Record<string, string | undefined> = { ...env };
  delete own['SAB_ADMIN_URL'];
  delete own['SAB_ADMIN_TOKEN'];
  if (!present(own['SAB_PUBLIC_URL'])) own['SAB_PUBLIC_URL'] = 'http://localhost';
  const config = parseServeEnv(own);
  const logger = createLogger({ level: 'warn', sink: (line) => io.err(line) });
  try {
    return await openRuntime(config, { logger, verify: false, loadCode });
  } catch (error) {
    if (!loadCode || config.codeExtensions.length === 0 || !(error instanceof ConfigError)) throw error;
    throw new ConfigError(
      `${error.message}\nThis command needs the code extensions of SAB_CODE_EXTENSIONS. Commands about people, tokens, grants and stores run without them.`,
    );
  }
}

const usesServerSettings = (env: Env): boolean =>
  SERVE_ENV_KEYS.some((k) => k === 'SAB_DATABASE' && present(env[k]));

function target(args: Parsed, env: Env): 'local' | 'remote' {
  const { local, remote } = args.flags;
  if (local && remote) throw new UsageError('Give --local or --remote, not both.');
  if (local) return 'local';
  if (remote) return 'remote';
  const address = present(env['SAB_ADMIN_URL']);
  if (address && usesServerSettings(env))
    throw new UsageError('Both SAB_DATABASE and SAB_ADMIN_URL are set: say --local or --remote.');
  return address ? 'remote' : 'local';
}

async function init(argv: readonly string[], { env, io }: AdminDeps): Promise<number> {
  const args = parseFlags(argv, LOCAL_COMMAND_FLAGS.init);
  const { name, email } = args.flags as { name?: string; email?: string };
  if (name === undefined || email === undefined || args.positionals.length > 0 || args.flags['remote'])
    throw new UsageError('Usage: storeadmin-bridge admin init --name <name> --email <email> [--token-only]');
  const runtime = await openDatabase(env, io);
  try {
    const { storage, clock, random } = runtime.deps;
    const { user, token } = await bootstrapOwner(storage, { name, email }, clock.now(), random);
    if (args.flags['tokenOnly']) io.out(token);
    else if (args.flags['json']) io.out(forTerminal(JSON.stringify({ user, token }, null, 2)));
    else
      io.out(
        forTerminal(
          `The first owner is ${user.email} (${user.id}).\nTheir admin token, shown once and valid for 30 days:\n${token}`,
        ),
      );
    return 0;
  } finally {
    await runtime.close();
  }
}

async function key(argv: readonly string[], { env, io }: AdminDeps): Promise<number> {
  const args = parseFlags(argv, LOCAL_COMMAND_FLAGS['key generate']);
  const [what, ...rest] = args.positionals;
  const version = args.flags['version'] as number | undefined;
  if (rest.length === 0 && what === 'generate') {
    const made = generateMasterKey(version ?? 1);
    io.out(args.flags['json'] ? JSON.stringify({ masterKey: made }) : made);
    return 0;
  }
  if (rest.length > 0 || what !== 'rotate' || version !== undefined || args.flags['remote'])
    throw new UsageError(
      'Usage: storeadmin-bridge admin key generate [--version <n>] | key rotate | key status',
    );
  const runtime = await openDatabase(env, io);
  try {
    const { storage, keyring, clock } = runtime.deps;
    const result = await rotateCredentials(storage, keyring);
    // For `key status` and the admin API: what could not be re-wrapped, and why.
    const status = rotationStatus(undefined, result, keyring, clock.now());
    await storage.settings.set(ROTATION_STATUS_KEY, JSON.stringify(status));
    await storage.audit.append({
      at: clock.now(),
      kind: 'admin',
      action: 'key.rotate',
      outcome: result.failed.length === 0 ? 'ok' : 'error',
    });
    if (args.flags['json']) io.out(forTerminal(JSON.stringify(result, null, 2)));
    else io.out(`Wrapped ${result.rewrapped} secret(s) with key version ${keyring.current.version}.`);
    for (const f of result.failed) io.err(forTerminal(oneLine(`${f.id}: ${f.message} ${f.hint}`)));
    return result.failed.length === 0 ? 0 : 1;
  } finally {
    await runtime.close();
  }
}

/** The command with the most words that match, and what follows them. */
function match(argv: readonly string[]): { command: Command; rest: string[] } {
  for (const n of [3, 2]) {
    const words = argv.slice(0, n).join(' ');
    const command = COMMANDS.find((c) => c.words === words);
    if (command !== undefined) return { command, rest: argv.slice(n) };
  }
  throw new UsageError('Unknown command. See "storeadmin-bridge admin help".');
}

async function run(argv: readonly string[], deps: AdminDeps): Promise<number> {
  const { env, io } = deps;
  rejectSecretFlags(argv);
  const [first] = argv;
  if (first === undefined || first === 'help' || argv.includes('--help')) {
    io.out(adminUsage());
    return first === undefined ? 2 : 0;
  }
  if (first === 'init') return init(argv.slice(1), deps);
  // `key status` asks the server, local or remote, like the other commands.
  if (first === 'key' && argv[1] !== 'status') return key(argv.slice(1), deps);

  const { command, rest } = match(argv);
  const args = parseFlags(rest, command.flags ?? {});
  if (args.positionals.length !== (command.args ?? 0))
    throw new UsageError(`Usage: storeadmin-bridge admin ${command.words} ${command.usage}`.trimEnd());
  // What the database or a server says may hold anything.
  const out = (text: string) => io.out(forTerminal(text));
  const err = (text: string) => io.err(forTerminal(text));
  const api =
    target(args, env) === 'remote'
      ? openRemote(env)
      : await openLocal(await openDatabase(env, io, command.code === true));
  try {
    const stdin: TtyLike | undefined = io.stdin ?? process.stdin;
    return await command.run({ args, env, stdin, api, out, err });
  } finally {
    await api.close();
  }
}

export async function admin(argv: readonly string[], deps: AdminDeps): Promise<number> {
  const say = (text: string) => deps.io.err(forTerminal(text));
  try {
    return await run(argv, deps);
  } catch (error) {
    if (error instanceof ApiFailure) {
      say(`admin: ${oneLine(error.message)} (${oneLine(error.code)})`);
      if (error.hint !== undefined) say(oneLine(error.hint));
      for (const line of error.details) say(`  ${oneLine(line)}`);
      return 1;
    }
    if (error instanceof UsageError || error instanceof ConfigError) {
      say(`admin: ${error.message}`);
      return 2;
    }
    // Ours from the first owner: it repeats no input.
    say(`admin: ${error instanceof Error ? oneLine(error.message) : 'it failed'}`);
    return 1;
  }
}

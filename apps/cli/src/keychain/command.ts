// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge keychain <store|check|delete> <name>`: sign-ins in the OS keychain (ADR-0027). Secrets are typed
// at a hidden prompt, piped, or taken from named environment variables; they are never printed.
import { cleanText, KEYCHAIN_PREFIX } from '@storeadmin-bridge/core';
import { type FlagSpec, parseFlags, rejectSecretFlags, UsageError } from '../admin/args.ts';
import { readSecrets, SECRET_FIELDS, type TtyLike } from '../admin/secret.ts';
import type { Env } from '../config.ts';
import { bindingFor, itemName, type Keychain, KeychainError, KINDS, type SecretKind } from './keychain.ts';

export interface KeychainIo {
  readonly env: Env;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly stdin?: TtyLike | undefined;
}

export const KEYCHAIN_USAGE = `Usage:
  storeadmin-bridge keychain store <name> --url <store> [--kind ${KINDS.join('|')}]
                                   [--username <user>] [--client-id <id>] [--secret-env NAME or PREFIX]
      Store the secrets of one sign-in to that store. The kind is oauth (an integration) unless you say
      otherwise. admin needs --username, ims needs --client-id. The secrets are read from a hidden prompt
      (or piped, one per line), or from environment variables: for oauth --secret-env takes a prefix, and
      reads <PREFIX>_CONSUMER_KEY, _CONSUMER_SECRET, _ACCESS_TOKEN and _ACCESS_TOKEN_SECRET.
      Never give a secret on the command line.
  storeadmin-bridge keychain check <name>    Say whether it is there and what it was stored for
  storeadmin-bridge keychain delete <name>   Remove it

Then write ${KEYCHAIN_PREFIX}<name> where the configuration expects a secret, e.g. SAB_CONSUMER_KEY=${KEYCHAIN_PREFIX}<name>.
For an integration all four settings get the same reference: each takes its own part.`;

export const KEYCHAIN_VERBS = ['store', 'check', 'delete'] as const;

export const STORE_FLAGS: FlagSpec = {
  url: 'string',
  kind: 'string',
  username: 'string',
  'client-id': 'string',
  'secret-stdin': 'boolean',
  'secret-env': 'string',
};

async function run(args: readonly string[], io: KeychainIo, keychain: Keychain): Promise<number> {
  rejectSecretFlags(args);
  const [word, ...rest] = args;
  if (word === undefined || word === 'help' || word === '--help') {
    io.out(KEYCHAIN_USAGE);
    return 0;
  }
  const verb = KEYCHAIN_VERBS.find((v) => v === word);
  if (verb === undefined) throw new UsageError(KEYCHAIN_USAGE);
  // Asking for help never does anything else, wherever it stands.
  if (rest.some((a) => a === '--help' || a.startsWith('--help='))) {
    io.out(KEYCHAIN_USAGE);
    return 0;
  }
  const { flags, positionals } = parseFlags(rest, verb === 'store' ? STORE_FLAGS : {});
  // The parser also knows the options of `admin`, which mean nothing here.
  if (['json', 'local', 'remote', 'help'].some((f) => Object.hasOwn(flags, f)))
    throw new UsageError(`Unknown option.\n${KEYCHAIN_USAGE}`);
  // The message never repeats the arguments: an extra one may be a secret.
  if (positionals.length !== 1) throw new UsageError(`keychain ${verb} takes one name.\n${KEYCHAIN_USAGE}`);
  const name = itemName(positionals[0] as string);
  if (verb === 'delete') {
    if (!keychain.delete(name)) {
      io.err(`There is no sign-in "${name}" in the ${keychain.label}.`);
      return 1;
    }
    io.out(`Deleted "${name}" from the ${keychain.label}.`);
    return 0;
  }
  if (verb === 'check') {
    const item = keychain.read(name);
    if (item === undefined) {
      io.err(`There is no sign-in "${name}" in the ${keychain.label}.`);
      return 1;
    }
    const who = item.who === undefined ? '' : `, ${item.kind === 'admin' ? 'user' : 'client id'} ${item.who}`;
    // Anybody who can write to the keychain wrote this: it goes to the screen without control characters.
    io.out(cleanText(`"${name}" is in the ${keychain.label}: ${item.kind} for ${item.url}${who}.`));
    return 0;
  }
  const url = flags['url'] as string | undefined;
  if (url === undefined) throw new UsageError('keychain store needs --url, the store the secrets are for.');
  const kind = (flags['kind'] ?? 'oauth') as SecretKind;
  if (!KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${KINDS.join(', ')}.`);
  const username = flags['username'] as string | undefined;
  const clientId = flags['clientId'] as string | undefined;
  if (username !== undefined && kind !== 'admin')
    throw new UsageError('--username only goes with --kind admin.');
  if (clientId !== undefined && kind !== 'ims')
    throw new UsageError('--client-id only goes with --kind ims.');
  const binding = bindingFor(kind, url, username ?? clientId);
  const fromEnv = flags['secretEnv'] as string | undefined;
  const secrets = await readSecrets(
    { env: fromEnv, stdin: (flags['secretStdin'] as boolean | undefined) ?? fromEnv === undefined },
    SECRET_FIELDS[kind],
    io.env,
    io.stdin,
    (text) => io.err(text.replace(/\n$/, '')),
  );
  keychain.write(name, binding, secrets);
  io.out(
    `Stored "${name}" in the ${keychain.label}: ${binding.kind} for ${binding.url}. Use it as ${KEYCHAIN_PREFIX}${name} in the configuration.`,
  );
  return 0;
}

export async function runKeychain(
  args: readonly string[],
  io: KeychainIo,
  keychain: Keychain,
): Promise<number> {
  try {
    return await run(args, io, keychain);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message);
      return 2;
    }
    if (error instanceof KeychainError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  }
}

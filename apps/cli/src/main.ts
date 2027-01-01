// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { admin } from './admin/index.ts';
import type { TtyLike } from './admin/secret.ts';
import { ConfigError, type Env, loadConfig } from './config.ts';
import { doctor } from './doctor.ts';
import { extension } from './extension/index.ts';
import { login } from './login.ts';
import { serveCommand } from './serve/index.ts';
import {
  CLIENTS,
  type Client,
  REMOTE_PLACEHOLDER_URL,
  remoteSnippet,
  snippet,
  workspaceEndpoint,
} from './snippets.ts';
import { startStdio } from './stdio.ts';

export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Where `admin` reads secrets and answers from. */
  readonly stdin?: TtyLike;
}

const USAGE = `storeadmin-bridge ${VERSION}: unofficial MCP server for Adobe Commerce and Magento Open Source (not affiliated with Adobe)

Usage:
  storeadmin-bridge [stdio]   Serve MCP over stdio (default)
  storeadmin-bridge serve     Serve a team over HTTP, with the credentials in one place
  storeadmin-bridge admin <command>
                              Manage the users, stores and tokens of a team server ("admin help")
  storeadmin-bridge login [connection]
                              Sign in as an admin user whose store asks for a two-factor code
  storeadmin-bridge doctor [connection]
                              Check the connections and permissions, and say what to fix
  storeadmin-bridge keychain <store|check|delete> <name>
                              Keep the secrets of a store in the keychain of this system ("keychain help")
  storeadmin-bridge doctor --clients
                              Check the configuration files of the MCP clients on this computer
  storeadmin-bridge doctor --server <url> [--secret-env NAME | --secret-stdin]
                              Check a team server
  storeadmin-bridge config <client> [--remote [<workspace url>]]
                              What to add to an MCP client: ${CLIENTS.join(', ')}
  storeadmin-bridge extension <command>
                              Write, check and test tools for the modules of your store, as data or as code
  storeadmin-bridge version   Print the version
  storeadmin-bridge help      This text

Settings are environment variables (SAB_*) or a file: docs/reference/configuration.md
First steps: docs/guide/getting-started.md`;

/** The words that `main` takes first: part of the public contract (ADR-0033). */
export const COMMAND_NAMES = [
  'stdio',
  'serve',
  'admin',
  'login',
  'keychain',
  'doctor',
  'extension',
  'config',
  'version',
  'help',
] as const;

export const COMMAND_ALIASES = {
  '--version': 'version',
  '-v': 'version',
  '--help': 'help',
  '-h': 'help',
} as const satisfies Readonly<Record<string, (typeof COMMAND_NAMES)[number]>>;

const commandOf = (word: string): (typeof COMMAND_NAMES)[number] | undefined =>
  Object.hasOwn(COMMAND_ALIASES, word)
    ? COMMAND_ALIASES[word as keyof typeof COMMAND_ALIASES]
    : COMMAND_NAMES.find((c) => c === word);

/** Takes no secret and no token: snippets hold placeholders. */
function configCommand(args: readonly string[], io: Io): number {
  const [client, flag, url, ...extra] = args;
  if (
    !(CLIENTS as readonly string[]).includes(client ?? '') ||
    (flag !== undefined && flag !== '--remote') ||
    extra.length > 0
  ) {
    io.err(
      `Name one of these clients: ${CLIENTS.join(', ')}. For a team server add --remote [<workspace url>].`,
    );
    return 2;
  }
  if (flag === undefined) {
    io.out(snippet(client as Client));
    return 0;
  }
  const endpoint = workspaceEndpoint(url ?? REMOTE_PLACEHOLDER_URL);
  if (endpoint === undefined) {
    // The value is not repeated: it may hold a token pasted by mistake.
    io.err(
      'The workspace address is https://<server>/w/<workspace>/mcp (http only for this machine), without credentials or a query.',
    );
    return 2;
  }
  const remote = remoteSnippet(client as Client, endpoint);
  io.out(remote.code);
  io.err(remote.where);
  return 0;
}

/** Exit code, or 'serving' while the stdio server runs. */
export async function main(
  argv: readonly string[],
  io: Io,
  env: Env = process.env,
): Promise<number | 'serving'> {
  const command = commandOf(argv[0] ?? 'stdio');
  switch (command) {
    case 'stdio':
      try {
        await startStdio(loadConfig(env), env);
        return 'serving';
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        io.err(`storeadmin-bridge: ${error.message}`);
        return 2;
      }
    case 'serve':
      if (argv.length > 1) break;
      return serveCommand(env, io);
    case 'admin':
      return admin(argv.slice(1), { env, io });
    case 'login':
      if (argv.length > 2) break;
      return login(argv[1], { env, io });
    case 'keychain': {
      const { runKeychain } = await import('./keychain/command.ts');
      const { Keychain } = await import('./keychain/keychain.ts');
      const { out, err } = io;
      return runKeychain(argv.slice(1), { env, out, err, stdin: io.stdin ?? process.stdin }, new Keychain());
    }
    case 'doctor':
      if (argv.slice(1).some((a) => a.startsWith('--'))) {
        const { runDoctorChecks } = await import('./checks/command.ts');
        const { out, err } = io;
        return runDoctorChecks(argv.slice(1), { env, out, err, stdin: io.stdin ?? process.stdin });
      }
      if (argv.length > 2) break;
      return doctor(argv[1], { env, io });
    case 'extension':
      return extension(argv.slice(1), { env, io });
    case 'config':
      return configCommand(argv.slice(1), io);
    case 'version':
      io.out(VERSION);
      return 0;
    case 'help':
      io.out(USAGE);
      return 0;
    case undefined:
      break;
    default:
      command satisfies never;
  }
  io.err(`Unknown command.\n\n${USAGE}`);
  return 2;
}

// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { admin } from './admin/index.ts';
import type { TtyLike } from './admin/secret.ts';
import { ConfigError, type Env, loadConfig } from './config.ts';
import { doctor } from './doctor.ts';
import { extension } from './extension/index.ts';
import { login } from './login.ts';
import { serveCommand } from './serve/index.ts';
import { CLIENTS, type Client, snippet } from './snippets.ts';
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
  storeadmin-bridge config <client>
                              What to add to an MCP client: ${CLIENTS.join(', ')}
  storeadmin-bridge extension <command>
                              Write, check and test tools for the modules of your store
  storeadmin-bridge version   Print the version
  storeadmin-bridge help      This text

Settings are environment variables (SAB_*) or a file: docs/reference/configuration.md
First steps: docs/guide/getting-started.md`;

/** Exit code, or 'serving' while the stdio server runs. */
export async function main(
  argv: readonly string[],
  io: Io,
  env: Env = process.env,
): Promise<number | 'serving'> {
  switch (argv[0] ?? 'stdio') {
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
      if (argv.length > 2) break;
      return doctor(argv[1], { env, io });
    case 'extension':
      return extension(argv.slice(1), { env, io });
    case 'config': {
      const client = argv[1] as Client;
      if (argv.length > 2 || !CLIENTS.includes(client)) {
        io.err(`Name one of these clients: ${CLIENTS.join(', ')}.`);
        return 2;
      }
      io.out(snippet(client));
      return 0;
    }
    case 'version':
    case '--version':
    case '-v':
      io.out(VERSION);
      return 0;
    case 'help':
    case '--help':
    case '-h':
      io.out(USAGE);
      return 0;
  }
  io.err(`Unknown command.\n\n${USAGE}`);
  return 2;
}

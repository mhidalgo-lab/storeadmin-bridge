// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { ConfigError, type Env, loadConfig } from './config.ts';
import { login } from './login.ts';
import { startStdio } from './stdio.ts';

export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const USAGE = `storeadmin-bridge ${VERSION}: unofficial MCP server for Adobe Commerce and Magento Open Source (not affiliated with Adobe)

Usage:
  storeadmin-bridge [stdio]   Serve MCP over stdio (default)
  storeadmin-bridge login [connection]
                              Sign in as an admin user whose store asks for a two-factor code
  storeadmin-bridge version   Print the version
  storeadmin-bridge help      This text

Settings are environment variables (SAB_*) or a file: docs/reference/configuration.md`;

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
    case 'login':
      if (argv.length > 2) break;
      return login(argv[1], { env, io });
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

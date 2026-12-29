// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { startStdio } from './stdio.ts';

export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const USAGE = `storeadmin-bridge ${VERSION}: unofficial MCP server for Adobe Commerce and Magento Open Source (not affiliated with Adobe)

Usage:
  storeadmin-bridge [stdio]   Serve MCP over stdio (default)
  storeadmin-bridge version   Print the version
  storeadmin-bridge help      This text`;

/** Exit code, or 'serving' while the stdio server runs. */
export function main(argv: readonly string[], io: Io): number | 'serving' {
  switch (argv[0] ?? 'stdio') {
    case 'stdio':
      startStdio();
      return 'serving';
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
    default:
      io.err(`Unknown command.\n\n${USAGE}`);
      return 2;
  }
}

// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension ...`: the commands for people who write or review an extension (ADR-0003).
import { check, type ExtensionDeps } from './check.ts';
import { init } from './init.ts';
import { test } from './test.ts';

const USAGE = `Usage:
  storeadmin-bridge extension check <file or id> [connection]
                              Check a manifest and show what it adds; with a connection, try it on that store
  storeadmin-bridge extension init --from-store [connection]
                              List the modules of a store that a manifest could be written for
  storeadmin-bridge extension init --from-store [connection] --module Vendor_Module [--out file.yaml]
                              Draft one
  storeadmin-bridge extension test <file or id> [tests file]
                              Run the cases of tests.yaml, with invented answers and no store

check and test take a code extension (a .ts or .js file, or a package) only with --run-code, because loading it runs it.`;

/** The subcommands, and the option that two of them take: part of the public contract (ADR-0033). */
export const EXTENSION_COMMANDS = ['check', 'init', 'test'] as const;
export const RUN_CODE_FLAG = 'run-code';

export async function extension(argv: readonly string[], deps: ExtensionDeps): Promise<number> {
  const [command, ...given] = argv;
  const runCode = given.includes(`--${RUN_CODE_FLAG}`);
  const args = given.filter((a) => a !== `--${RUN_CODE_FLAG}`);
  if (command === 'check' && (args.length === 1 || args.length === 2)) return check(args, deps, runCode);
  if (command === 'test') return test(args, deps, runCode);
  if (command === 'init') return init(args, deps);
  if (command === undefined || command === 'help') {
    deps.io.out(USAGE);
    return 0;
  }
  deps.io.err(USAGE);
  return 2;
}

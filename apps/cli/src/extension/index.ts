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
                              Run the cases of tests.yaml, with invented answers and no store`;

export async function extension(argv: readonly string[], deps: ExtensionDeps): Promise<number> {
  const [command, ...args] = argv;
  if (command === 'check' && (args.length === 1 || args.length === 2)) return check(args, deps);
  if (command === 'test') return test(args, deps);
  if (command === 'init') return init(args, deps);
  if (command === undefined || command === 'help') {
    deps.io.out(USAGE);
    return 0;
  }
  deps.io.err(USAGE);
  return 2;
}

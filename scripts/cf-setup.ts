// SPDX-License-Identifier: Apache-2.0
// pnpm cf:setup: deploys the team server to Cloudflare. See scripts/cf/setup.ts and docs/guide/cloudflare.md.
import { parseArgs } from 'node:util';
import { askTerminal } from '../apps/cli/src/prompt.ts';
import { SetupError } from './cf/config.ts';
import { runSetup } from './cf/setup.ts';
import { localWrangler } from './cf/wrangler.ts';

const USAGE = `Usage: pnpm cf:setup [options]
  --public-url URL          address people use, https. Default: the workers.dev address of the Worker
  --code-extensions LIST    code extensions to compile into the Worker: files and packages, separated by commas.
                            They run with all the rights of the Worker. Without it the Worker holds none.
  --name NAME               name of the Worker. Default: storeadmin-bridge
  --database NAME           name of the D1 database. Default: storeadmin-bridge
  --plan free|paid          your Workers plan. Default: free
  --key-file PATH           where the master key is saved. Default: apps/worker/.sab-master-key.env
  --owner-name NAME         the first owner; asked for when not given
  --owner-email EMAIL
  --skip-owner              make no owner
  --admin-token-for EMAIL   only make a new admin token for this owner
  --rotate-key              only give the Worker a new master key beside the old one
  --finish-rotation         only take the old key away, once every credential is sealed with the new one
  --replace-dns             do not ask before the DNS records of a new --public-url are replaced
  --adopt                   take over the Worker and database of these names when no configuration is here
With SAB_OTEL_HEADERS set in the environment, it is stored as a secret of the Worker.
Safe to run again: it keeps the names and settings of the last run, the database and the master key.`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'public-url': { type: 'string' },
      name: { type: 'string' },
      database: { type: 'string' },
      plan: { type: 'string' },
      'key-file': { type: 'string' },
      'owner-name': { type: 'string' },
      'owner-email': { type: 'string' },
      'skip-owner': { type: 'boolean' },
      'admin-token-for': { type: 'string' },
      'rotate-key': { type: 'boolean' },
      'finish-rotation': { type: 'boolean' },
      'replace-dns': { type: 'boolean' },
      adopt: { type: 'boolean' },
      'code-extensions': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  await runSetup(
    {
      publicUrl: values['public-url'],
      name: values.name,
      database: values.database,
      plan: values.plan,
      keyFile: values['key-file'],
      ownerName: values['owner-name'],
      ownerEmail: values['owner-email'],
      skipOwner: values['skip-owner'],
      adminTokenFor: values['admin-token-for'],
      rotateKey: values['rotate-key'],
      finishRotation: values['finish-rotation'],
      replaceDns: values['replace-dns'],
      adopt: values.adopt,
      codeExtensions: values['code-extensions']
        ?.split(',')
        .map((e) => e.trim())
        .filter((e) => e !== ''),
      // From the environment, never the command line: it usually holds an API key.
      otelHeaders: process.env['SAB_OTEL_HEADERS'],
    },
    {
      wrangler: localWrangler(),
      out: (line) => console.log(line),
      ask: process.stdin.isTTY ? askTerminal : undefined,
    },
  );
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  const usage = (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') === true;
  if (!usage && !(error instanceof SetupError) && (error as Error).message !== 'cancelled') throw error;
  console.error(`cf:setup: ${(error as Error).message}${usage ? `\n${USAGE}` : ''}`);
  process.exitCode = usage ? 2 : 1;
}

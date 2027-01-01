// SPDX-License-Identifier: Apache-2.0
// `admin config export|import` (ADR-0031): the configuration of a team server as a file, over the admin API, local or
// remote. The file holds no secret, but names people and stores: it is made for its owner only.
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { CONFIG_FILE_MAX_BYTES } from '@storeadmin-bridge/http-app';
import { UsageError } from './args.ts';
import type { Command, Ctx } from './commands.ts';
import { oneLine, type Row } from './output.ts';

const sameFile = (a: string, b: string): boolean => {
  try {
    const [x, y] = [statSync(a), statSync(b)];
    return (x.dev === y.dev && x.ino === y.ino) || realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/** A new file only. What a failed write leaves of it is removed; a file that was there is not touched. */
function writeNew(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * Whole or not at all, and over an existing file only with `force`: written beside it, then renamed over it or linked to
 * its name. Where there are no hard links, it is created directly, which still refuses an existing file. Mode 0600;
 * Windows has no such modes, there the file has the permissions of its folder. Never over the database of the server.
 */
export function writeConfigFile(
  path: string,
  text: string,
  force: boolean,
  database: string | undefined,
): void {
  if (database !== undefined && database !== '')
    for (const file of [database, `${database}-wal`, `${database}-shm`, `${database}-journal`])
      if (resolve(path) === resolve(file) || sameFile(path, file))
        throw new UsageError('--out is the database of the server.');
  // A name that nothing else has; only a file that this call made is removed.
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  let made = false;
  try {
    writeNew(temporary, text);
    made = true;
    if (force) renameSync(temporary, path);
    else
      try {
        linkSync(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        writeNew(path, text);
      }
  } catch (error) {
    throw new UsageError(
      made && (error as NodeJS.ErrnoException).code === 'EEXIST' && !force
        ? 'The file exists already. Choose another name or pass --force to replace it.'
        : 'The file could not be written.',
    );
  } finally {
    // After a rename it is gone already.
    if (made) rmSync(temporary, { force: true });
  }
}

/** One regular file, read through one descriptor, never more than the cap. */
export function readConfigFile(path: string): string {
  let fd: number | undefined;
  try {
    // O_NONBLOCK: opening a pipe must not hang.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) throw new UsageError('--in must be a regular file.');
    if (info.size > CONFIG_FILE_MAX_BYTES)
      throw new UsageError(`The file is larger than ${CONFIG_FILE_MAX_BYTES} bytes.`);
    return readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError('--in could not be read.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

function section(c: Ctx, title: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  c.out(title);
  for (const line of lines) c.out(`  ${oneLine(line)}`);
}

function showPlan(c: Ctx, plan: Row): void {
  for (const item of (plan['items'] ?? []) as Row[]) {
    const reason = item['reason'] === undefined ? '' : `  (${String(item['reason'])})`;
    c.out(oneLine(`${String(item['action'])} ${String(item['kind'])} ${String(item['name'])}${reason}`));
    for (const line of list(item['details'])) c.out(`    ${oneLine(line)}`);
  }
  section(c, 'Not on this server:', list(plan['missing']));
  section(c, 'Look twice:', list(plan['warnings']));
  section(c, 'Switched on by this file (--allow-switches):', list(plan['switches']));
  section(c, 'More access given by this file (--allow-wider-access):', list(plan['wider']));
}

export function configCommands(call: (c: Ctx, path: string, body: unknown) => Promise<Row>): Command[] {
  return [
    {
      words: 'config export',
      usage: '--out <file> [--force]',
      flags: { out: 'string', force: 'boolean' },
      async run(c) {
        const out = c.args.flags['out'];
        if (typeof out !== 'string' || out === '-')
          throw new UsageError('admin config export needs --out <file> (the file to create).');
        const result = await call(c, '/config/export', {});
        writeConfigFile(out, String(result['file']), c.args.flags['force'] === true, c.env['SAB_DATABASE']);
        const { file: _file, ...rest } = result;
        if (c.args.flags['json'] === true) c.out(JSON.stringify({ out, ...rest }, null, 2));
        else {
          c.out(`Wrote ${out} (mode 0600). It holds no secret, and it names people and stores.`);
          section(c, 'To enter again on the other server:', list(result['enterAgain']));
          section(c, 'Not in the file:', list(result['notIncluded']));
        }
        return 0;
      },
    },
    {
      words: 'config import',
      // It tells what code is deployed, which only a loaded module says.
      code: true,
      usage: '--in <file> [--update] [--apply --plan <digest>] [--allow-switches] [--allow-wider-access]',
      flags: {
        in: 'string',
        update: 'boolean',
        apply: 'boolean',
        plan: 'string',
        'allow-switches': 'boolean',
        'allow-wider-access': 'boolean',
      },
      async run(c) {
        const { flags } = c.args;
        const file = flags['in'];
        if (typeof file !== 'string') throw new UsageError('admin config import needs --in <file>.');
        const apply = flags['apply'] === true;
        const plan = flags['plan'] as string | undefined;
        if (apply !== (plan !== undefined))
          throw new UsageError(
            '--apply and --plan go together: run without them first, which shows the plan.',
          );
        const result = await call(c, '/config/import', {
          file: readConfigFile(file),
          update: flags['update'] === true,
          apply,
          ...(plan === undefined ? {} : { plan }),
          allowSwitches: flags['allowSwitches'] === true,
          allowWiderAccess: flags['allowWiderAccess'] === true,
        });
        if (flags['json'] === true) {
          c.out(JSON.stringify(result, null, 2));
          return 0;
        }
        showPlan(c, result);
        if (result['applied'] === true) c.err('Applied.');
        else
          c.err(
            `Dry run: nothing was changed. To make these changes, add: --apply --plan ${String(result['plan'])}`,
          );
        return 0;
      },
    },
  ];
}

// SPDX-License-Identifier: Apache-2.0
// Code extensions of `serve` and `admin` (ADR-0024). The modules import nothing, so that they load here as anywhere:
// what Node does with a real one is in code-extension.test.ts and the tests of the loader.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateMasterKey } from '@storeadmin-bridge/auth';
import { createLogger } from '@storeadmin-bridge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { parseServeEnv } from '../src/serve/env.ts';
import { startServe } from '../src/serve/index.ts';
import { cli } from './cli-run.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-serve-code-'));
const write = (name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const source = (description: string) => `
export default {
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'acme-notes',
  version: '1.0.0',
  title: 'Notes for Acme (unofficial)',
  operations: { notes: { rest: 'GET /V1/acme/notes', search: {} } },
  tools: {
    list_notes: {
      title: 'List notes',
      description: '${description}',
      input: {},
      reads: { notes: { fields: ['id'] } },
      maxRequests: 1,
      storeScope: 'global',
      run: async () => ({ summary: 'none' }),
    },
  },
};
`;
const notes = write('notes.mjs', source('Lists every note of the module, for tests.'));
const changed = write('changed.mjs', source('Lists each note of the module, said otherwise.'));
const broken = write('broken.mjs', "throw new Error('SECRET-WORDS-OF-THE-ERROR');\n");

const ENV: Record<string, string> = {
  SAB_DATABASE: join(dir, 'bridge.db'),
  SAB_MASTER_KEY: generateMasterKey(1),
  SAB_PUBLIC_URL: 'http://127.0.0.1:8787',
  SAB_LISTEN: '127.0.0.1:0',
};
const run = (env: Record<string, string>, ...args: string[]) => cli(args, { ...ENV, ...env });
const serve = async (env: Record<string, string>) =>
  (await startServe({ ...ENV, ...env }, { logger: createLogger({ sink: () => {} }) })).close();

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('SAB_CODE_EXTENSIONS of a team server', () => {
  it('takes full paths of files only', () => {
    const env = { ...ENV, SAB_CODE_EXTENSIONS: `${notes}, ${broken}` };
    expect(parseServeEnv(env).codeExtensions).toEqual([notes, broken]);
    for (const value of ['./notes.mjs', 'sab-acme', join(dir, 'a.yaml')])
      expect(() => parseServeEnv({ ...ENV, SAB_CODE_EXTENSIONS: value })).toThrow(ConfigError);
  });

  it('records what it loads at the start, and stops the start for one it cannot use', async () => {
    const owner = await run({}, 'admin', 'init', '--name', 'Ada', '--email', 'ada@example.com');
    expect(owner.code, owner.err).toBe(0);

    const failed = await run({ SAB_CODE_EXTENSIONS: `${notes},${broken}` }, 'serve');
    expect(failed.code, failed.err).toBe(2);
    expect(failed.err).toContain('cannot be loaded');
    expect(`${failed.out}${failed.err}`).not.toContain('SECRET-WORDS');
    const twice = await run({ SAB_CODE_EXTENSIONS: `${notes},${notes}` }, 'serve');
    expect(twice.code, twice.err).toBe(2);

    // Nothing is recorded by a start that failed, nor by `admin`.
    expect((await run({ SAB_CODE_EXTENSIONS: notes }, 'admin', 'extension', 'list')).out).not.toContain(
      'acme-notes',
    );
    await serve({ SAB_CODE_EXTENSIONS: notes });
    const list = await run({ SAB_CODE_EXTENSIONS: notes }, 'admin', 'extension', 'list', '--json');
    expect(list.out, list.err).toContain('"kind": "code"');
    expect(list.out).toContain('"deployed": true');
    expect((await run({}, 'admin', 'extension', 'list', '--json')).out).not.toContain('"deployed"');

    const other = await run({ SAB_CODE_EXTENSIONS: changed }, 'serve');
    expect(other.code, other.err).toBe(2);
    expect(other.err).toContain('new version number');
  });

  it('records nothing when its port is taken, and nothing of a start that fails', async () => {
    const env = { SAB_DATABASE: join(dir, 'port.db') };
    expect((await run(env, 'admin', 'init', '--name', 'Ada', '--email', 'ada@example.com')).code).toBe(0);
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { port } = taken.address() as AddressInfo;
    const busy = { ...env, SAB_CODE_EXTENSIONS: notes, SAB_LISTEN: `127.0.0.1:${port}` };
    await expect(serve(busy)).rejects.toThrow(/Cannot listen/);
    taken.close();
    const list = () => run({ ...env, SAB_CODE_EXTENSIONS: notes }, 'admin', 'extension', 'list', '--json');
    expect((await list()).out).not.toContain('acme-notes');

    // Refused by what the database holds: the one that is new beside it is not recorded either.
    await serve({ ...env, SAB_CODE_EXTENSIONS: notes });
    const other = write(
      'other.mjs',
      source('Another module that is new here.').replace('acme-notes', 'acme-other'),
    );
    await expect(serve({ ...env, SAB_CODE_EXTENSIONS: `${other},${changed}` })).rejects.toThrow(
      /new version number/,
    );
    const after = await run({ ...env, SAB_CODE_EXTENSIONS: other }, 'admin', 'extension', 'list', '--json');
    expect(after.out, after.err).toContain('acme-notes');
    expect(after.out).not.toContain('acme-other');
  });

  it('loads modules for the commands that need them only, and says so when one fails', async () => {
    const env = { SAB_DATABASE: join(dir, 'broken.db'), SAB_CODE_EXTENSIONS: broken };
    expect((await run(env, 'admin', 'init', '--name', 'Ada', '--email', 'ada@example.com')).code).toBe(0);
    for (const command of [
      ['user', 'list'],
      ['token', 'list'],
    ]) {
      const urgent = await run(env, 'admin', ...command);
      expect(urgent.code, urgent.err).toBe(0);
    }
    const needs = await run(env, 'admin', 'extension', 'list');
    expect(needs.code).toBe(2);
    expect(needs.err).toContain('SAB_CODE_EXTENSIONS');
    expect(needs.err).toContain('run without');
  });

  it('shows in the list what is deployed, as far as it knows', async () => {
    const env = { SAB_DATABASE: join(dir, 'shown.db') };
    expect((await run(env, 'admin', 'init', '--name', 'Ada', '--email', 'ada@example.com')).code).toBe(0);
    await serve({ ...env, SAB_CODE_EXTENSIONS: notes });
    const there = await run({ ...env, SAB_CODE_EXTENSIONS: notes }, 'admin', 'extension', 'list');
    expect(there.out, there.err).toMatch(/acme-notes\s+code\s+yes/);
    const blind = await run(env, 'admin', 'extension', 'list');
    expect(blind.out, blind.err).toMatch(/acme-notes\s+code\s+unknown/);
    // Beside the database nobody removes the record of what a server may have.
    const removed = await run(env, 'admin', 'extension', 'uninstall', 'acme-notes@1.0.0');
    expect(removed.code).toBe(1);
    expect(removed.err).toContain('not known beside the database');
  });
});

// SPDX-License-Identifier: Apache-2.0
// Code extensions of `serve` and `admin` (ADR-0024). The modules import nothing, so that they load here as anywhere:
// what Node does with a real one is in code-extension.test.ts and the tests of the loader.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    expect((await run({}, 'admin', 'extension', 'list', '--json')).out).toContain('"deployed": false');

    const other = await run({ SAB_CODE_EXTENSIONS: changed }, 'serve');
    expect(other.code, other.err).toBe(2);
    expect(other.err).toContain('new version number');
  });
});

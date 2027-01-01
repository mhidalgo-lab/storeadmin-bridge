// SPDX-License-Identifier: Apache-2.0
// Code extensions in the program (ADR-0024). Whatever loads a module runs as a process of its own, as in use.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-code-'));
const write = (name: string, text: string): string => {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const source = (id: string, top = '') => `
import { defineExtension } from 'storeadmin-bridge/sdk';
${top}
const note: string = 'typed';
export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: '${id}',
  version: '1.0.0',
  title: 'Notes for Acme (unofficial)',
  operations: { notes: { rest: 'GET /V1/acme/notes', search: {} } },
  tools: {
    list_notes: {
      title: 'List notes',
      description: 'Lists every note of the module, for tests.',
      input: {},
      reads: { notes: { fields: ['id'] } },
      maxRequests: 1,
      storeScope: 'global',
      async run(input, store) {
        console.log('SAID-BY-RUN');
        const { rows } = await store.read('notes');
        return { summary: note, tables: [{ name: 'found', rows }] };
      },
    },
  },
});
`;
const own = write('own.ts', source('acme-notes', "console.log('SAID-ON-LOAD'); console.info('AND-INFO');"));
write(
  'tests.yaml',
  `cases:
  - name: lists notes
    tool: list_notes
    answers: { notes: { items: [{ id: 1 }], total_count: 1 } }
    expect: { rows: 1 }
`,
);

let shop: Server;
const ENV: Record<string, string> = {
  PATH: process.env['PATH'] ?? '',
  SAB_STATE_DIR: dir,
  SAB_BEARER_TOKEN: 'fake-token-for-the-test',
};
beforeAll(async () => {
  shop = createServer((req, res) => {
    const notes = (req.url ?? '').includes('/V1/acme/notes');
    res.writeHead(notes ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(notes ? { items: [{ id: 41 }], total_count: 1 } : { message: 'none' }));
  });
  await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
  ENV['SAB_URL'] = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => {
  shop.close();
  rmSync(dir, { recursive: true, force: true });
});

const entry = (name: string): string[] => [
  '--conditions=source',
  fileURLToPath(new URL(name, import.meta.url)),
];
/** The stdio server with its input closed after one line, so that all of its stdout is seen. */
const start = (env: Record<string, string>) =>
  spawnSync(process.execPath, entry('stdio-entry.ts'), {
    env: { ...ENV, ...env },
    cwd: dir,
    encoding: 'utf8',
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`,
    timeout: 20_000,
  });
const command = (...args: string[]) => {
  const r = spawnSync(process.execPath, [...entry('extension-entry.ts'), ...args], {
    env: ENV,
    cwd: dir,
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
};
async function connect(env: Record<string, string>) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: entry('stdio-entry.ts'),
    env: { ...ENV, ...env },
    cwd: dir,
    stderr: 'pipe',
  });
  let log = '';
  transport.stderr?.on('data', (chunk) => {
    log += String(chunk);
  });
  await client.connect(transport);
  return { client, log: () => log };
}
const text = (r: { content: unknown }) =>
  (r.content as Array<{ text: string }>).map((c) => c.text).join('\n');

describe('the setting', () => {
  const base = { SAB_URL: 'https://store.example.com', SAB_BEARER_TOKEN: 't' };

  it('takes files from the working folder and names of packages', () => {
    const c = loadConfig({ ...base, SAB_CODE_EXTENSIONS: './a.ts, /x/b.mjs, sab-acme, @acme/sab/notes' });
    expect(c.codeExtensions).toEqual([
      join(process.cwd(), 'a.ts'),
      '/x/b.mjs',
      'sab-acme',
      '@acme/sab/notes',
    ]);
  });

  it('takes files from the folder of the file of SAB_CONFIG', () => {
    const file = write(
      'conf/sab.yaml',
      'code_extensions: [../own.ts]\nconnections:\n  a: { url: https://a.example.com, admin: { username: jane } }\n',
    );
    const c = loadConfig({ SAB_CONFIG: file });
    expect(c.codeExtensions).toEqual([own]);
    expect(c.codeBase).toBe(join(dir, 'conf'));
  });

  it.each(['./folder', './a.yaml', 'a.yaml', 'https://example.com/a', 'not a package', '#x'])(
    'refuses %s',
    (value) => {
      expect(() => loadConfig({ ...base, SAB_CODE_EXTENSIONS: value })).toThrow(ConfigError);
    },
  );

  it('is not a connection of its own', () => {
    expect(loadConfig({ SAB_CODE_EXTENSIONS: './a.ts' }).connections).toEqual([]);
  });
});

describe('a code extension over stdio', () => {
  it('serves its tool, and what it writes with console does not reach stdout', async () => {
    const c = await connect({ SAB_CODE_EXTENSIONS: './own.ts' });
    try {
      expect((await c.client.listTools()).tools.map((t) => t.name)).toContain('acme_notes_list_notes');
      const r = await c.client.callTool({ name: 'acme_notes_list_notes', arguments: {} });
      expect(text(r)).toContain('41');
      expect(text(await c.client.callTool({ name: 'whoami', arguments: {} }))).toContain(
        'acme-notes 1.0.0 (code, runs in this server)',
      );
    } finally {
      await c.client.close();
    }
    for (const said of ['SAID-ON-LOAD', 'AND-INFO', 'SAID-BY-RUN']) expect(c.log()).toContain(said);
    expect(c.log()).toMatch(/"id":"acme-notes".*"code":true/);

    const raw = start({ SAB_CODE_EXTENSIONS: './own.ts' });
    const lines = raw.stdout.split('\n').filter((l) => l !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(JSON.parse(line)).toHaveProperty('jsonrpc', '2.0');
    expect(raw.stderr).toContain('SAID-ON-LOAD');
  });

  it('comes from a package, found from the folder of the configuration', async () => {
    write(
      'node_modules/sab-acme/package.json',
      '{ "name": "sab-acme", "type": "module", "exports": "./index.js" }',
    );
    write(
      'node_modules/sab-acme/index.js',
      source('acme-package').replace('const note: string', 'const note'),
    );
    const c = await connect({ SAB_CODE_EXTENSIONS: 'sab-acme' });
    try {
      expect((await c.client.listTools()).tools.map((t) => t.name)).toContain('acme_package_list_notes');
    } finally {
      await c.client.close();
    }
  });

  it('goes on after a promise that the extension left behind', async () => {
    write(
      'leaves.ts',
      source('acme-leaves', "setTimeout(() => void Promise.reject(new Error('left behind')), 50);"),
    );
    const c = await connect({ SAB_CODE_EXTENSIONS: './leaves.ts' });
    try {
      await new Promise((done) => setTimeout(done, 300));
      expect((await c.client.listTools()).tools.length).toBeGreaterThan(0);
      expect(c.log()).toContain('left behind');
    } finally {
      await c.client.close();
    }
  });

  it.each([
    [
      'a module that fails',
      "throw new Error('no ' + process.env['SAB_BEARER_TOKEN']);",
      /cannot be loaded \(Error\)/,
    ],
    ['a module that is not there', "import 'sab-nothing';", /cannot be loaded \(ERR_MODULE_NOT_FOUND\)/],
  ])('stops the start with %s, and says nothing of the environment', (_name, top, message) => {
    write('broken.ts', source('acme-broken', top));
    const r = start({ SAB_CODE_EXTENSIONS: './broken.ts' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(message);
    expect(r.stderr).not.toContain('fake-token-for-the-test');
  });

  it.each([
    [
      'a wrong declaration',
      source('acme-wrong').replace("storeScope: 'global',", ''),
      /cannot be used:.*storeScope/,
    ],
    ['the id of one that comes with the package', source('cronjob-manager'), /comes with this package/],
    ['no default export', 'export const a = 1;', /cannot be used/],
  ])('stops the start with %s', (_name, code, message) => {
    write('wrong.ts', code);
    const r = start({ SAB_CODE_EXTENSIONS: './wrong.ts' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
  });

  it('refuses two with one id, a manifest included', () => {
    write('twin.ts', source('acme-notes'));
    const r = start({ SAB_CODE_EXTENSIONS: './own.ts,./twin.ts' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('cannot be used');
  });
});

describe('extension check and test of code', () => {
  it('do not load a module without --run-code', () => {
    for (const args of [
      ['check', './own.ts'],
      ['test', './own.ts'],
    ]) {
      const r = command(...args);
      expect(r.code).toBe(1);
      expect(r.text).toContain('loading it runs it');
      expect(r.text).not.toContain('SAID-ON-LOAD');
    }
  });

  it('say what it declares and run its cases', () => {
    const checked = command('check', './own.ts', '--run-code');
    expect(checked.code).toBe(0);
    expect(checked.text).toContain('THIS EXTENSION IS CODE');
    expect(checked.text).toContain('acme_notes_list_notes()');
    const tested = command('test', './own.ts', '--run-code');
    expect(tested.text).toContain('1 of 1 cases passed.');
    expect(tested.code).toBe(0);
  });

  it('is shown as code by doctor, which asks the store', async () => {
    // Not spawnSync: the shop runs here and has to answer.
    const child = spawn(process.execPath, [...entry('extension-entry.ts'), 'doctor'], {
      env: { ...ENV, SAB_CODE_EXTENSIONS: './own.ts' },
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    await once(child, 'close');
    expect(out).toContain('acme-notes 1.0.0 is a code extension');
  });

  it('show why a module cannot be loaded', () => {
    write('broken.ts', "throw new Error('the reason of the module');");
    const r = command('check', './broken.ts', '--run-code');
    expect(r.code).toBe(1);
    expect(r.text).toContain('the reason of the module');
  });

  it('pass for the reference extension of the repository', () => {
    const file = fileURLToPath(new URL('../../../examples/out-of-stock/extension.ts', import.meta.url));
    const r = command('test', file, '--run-code');
    expect(r.text).toContain('4 of 4 cases passed.');
    expect(r.text).not.toMatch(/^(?:fail|warning {2}\w+ is not)/m);
    expect(r.code).toBe(0);
  });
});

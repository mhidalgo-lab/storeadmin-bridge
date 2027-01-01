// SPDX-License-Identifier: Apache-2.0
// Code extensions in the program (ADR-0024). Whatever loads a module runs as a process of its own, as in use.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkEntry } from '../src/checks/entries.ts';
import { ConfigError, isFullPath, loadConfig } from '../src/config.ts';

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

  it('takes full paths of files from the environment', () => {
    const c = loadConfig({ ...base, SAB_CODE_EXTENSIONS: ` ${join(dir, 'a.ts')}, ${join(dir, 'b.mjs')}` });
    expect(c.codeExtensions).toEqual([join(dir, 'a.ts'), join(dir, 'b.mjs')]);
  });

  it.each(['./a.ts', '../a.ts', 'a.ts', 'sab-acme', '@acme/sab', join(dir, 'folder'), join(dir, 'a.yaml')])(
    'refuses %s in the environment, and points to SAB_CONFIG',
    (value) => {
      expect(() => loadConfig({ ...base, SAB_CODE_EXTENSIONS: value })).toThrow(/full paths.*SAB_CONFIG/);
    },
  );

  it('counts a Windows path as full only with its drive or server', () => {
    for (const path of ['C:\\x\\a.ts', 'c:/x/a.ts', '\\\\server\\share\\a.ts'])
      expect(isFullPath(path, 'win32')).toBe(true);
    // All of these are on the drive, or in the folder, that the server is started in.
    for (const path of ['\\x\\a.ts', '/x/a.ts', 'C:a.ts', 'a.ts'])
      expect(isFullPath(path, 'win32')).toBe(false);
  });

  const a = 'connections:\n  a: { url: https://a.example.com, admin: { username: jane } }\n';

  it('takes packages from the file, also those that end in .js', () => {
    const file = write(
      'names/sab.yaml',
      `code_extensions: [chart.js, "@acme/sab.js", sab-acme, ./a.js, b.mjs]\n${a}`,
    );
    expect(loadConfig({ SAB_CONFIG: file }).codeExtensions).toEqual([
      'chart.js',
      '@acme/sab.js',
      'sab-acme',
      join(dir, 'names', 'a.js'),
      join(dir, 'names', 'b.mjs'),
    ]);
  });

  it('wants a full path of the file of SAB_CONFIG when it names code', () => {
    // Under the working folder: on Windows the temporary folder can be on another drive, with no relative path to it.
    const here = mkdtempSync(join(process.cwd(), '.sab-code-'));
    try {
      const file = join(here, 'sab.yaml');
      writeFileSync(file, `code_extensions: [./a.ts]\n${a}`);
      expect(() => loadConfig({ SAB_CONFIG: relative(process.cwd(), file) })).toThrow(/must be a full path/);
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it.each(['./folder', './a.yaml', 'a.yaml', 'https://example.com/a', 'not a package', '#x'])(
    'refuses %s in the file',
    (value) => {
      const file = write('bad/sab.yaml', `code_extensions: ["${value}"]\n${a}`);
      expect(() => loadConfig({ SAB_CONFIG: file })).toThrow(ConfigError);
    },
  );

  it('is not a connection of its own', () => {
    expect(loadConfig({ SAB_CODE_EXTENSIONS: join(dir, 'a.ts') }).connections).toEqual([]);
  });
});

describe('a code extension over stdio', () => {
  it('serves its tool, and what it writes with console does not reach stdout', async () => {
    const c = await connect({ SAB_CODE_EXTENSIONS: own });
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

    const raw = start({ SAB_CODE_EXTENSIONS: own });
    const lines = raw.stdout.split('\n').filter((l) => l !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(JSON.parse(line)).toHaveProperty('jsonrpc', '2.0');
    expect(raw.stderr).toContain('SAID-ON-LOAD');
  });

  it('ends without the words of an error that nobody caught', () => {
    const thrower = write(
      'thrower.ts',
      source(
        'acme-thrower',
        "setTimeout(() => { throw new TypeError(['jane', 'example.com'].join('@')); }, 0);",
      ),
    );
    const r = start({ SAB_CODE_EXTENSIONS: thrower });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TypeError');
    expect(r.stderr).toContain('thrower.ts');
    expect(r.stderr).not.toContain('jane@example.com');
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
    const file = write(
      'conf2/sab.yaml',
      `code_extensions: [sab-acme]\nconnections:\n  default: { url: ${ENV['SAB_URL']}, integration: { bearer_token: "\${SAB_BEARER_TOKEN}" }, extensions: [acme-package] }\n`,
    );
    const c = await connect({ SAB_CONFIG: file, SAB_URL: '' });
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
    const c = await connect({ SAB_CODE_EXTENSIONS: join(dir, 'leaves.ts') });
    try {
      await new Promise((done) => setTimeout(done, 300));
      expect((await c.client.listTools()).tools.length).toBeGreaterThan(0);
      expect(c.log()).toContain('nobody waited for it');
      expect(c.log()).not.toContain('left behind');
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
    const r = start({ SAB_CODE_EXTENSIONS: join(dir, 'broken.ts') });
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
    const r = start({ SAB_CODE_EXTENSIONS: join(dir, 'wrong.ts') });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
  });

  it('refuses two with one id, a manifest included', () => {
    write('twin.ts', source('acme-notes'));
    const r = start({ SAB_CODE_EXTENSIONS: `${own},${join(dir, 'twin.ts')}` });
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
      env: { ...ENV, SAB_CODE_EXTENSIONS: own },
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
    expect(r.text).toContain('5 of 5 cases passed.');
    expect(r.text).not.toMatch(/^(?:fail|warning {2}\w+ is not)/m);
    expect(r.code).toBe(0);
  });
});

describe('what else the program says of code', () => {
  it('doctor --clients accepts the setting alone, and checks its value', () => {
    const said = (value: string) =>
      checkEntry(
        { command: 'npx', args: ['-y', 'storeadmin-bridge'], env: { SAB_CODE_EXTENSIONS: value } },
        'local server',
        'claude-code',
      )
        .map((f) => f.message)
        .join('\n');
    expect(said(join(dir, 'own.ts'))).not.toContain('SAB_URL');
    expect(said('./own.ts')).toContain('full paths');
    expect(said('./own.ts')).not.toContain('./own.ts');
  });

  it.each(['@acme/sab', 'sab-nothing', 'chart.js'])('check asks for --run-code for %s', (name) => {
    const r = command('check', name);
    expect(r.code).toBe(1);
    expect(r.text).toContain('--run-code');
  });

  it('says what to do with a module that Node reads as CommonJS', () => {
    write('cjs/package.json', '{ "type": "commonjs" }');
    const file = write('cjs/ext.ts', source('acme-cjs'));
    expect(start({ SAB_CODE_EXTENSIONS: file }).stderr).toContain('name it .mts');
    expect(command('check', './cjs/ext.ts', '--run-code').text).toContain('name it .mts');
  });

  it('doctor names one that no connection turns on', async () => {
    const file = write(
      'off/sab.yaml',
      `code_extensions: [../own.ts]\nconnections:\n  default: { url: ${ENV['SAB_URL']}, integration: { bearer_token: "\${SAB_BEARER_TOKEN}" } }\n`,
    );
    const child = spawn(process.execPath, [...entry('extension-entry.ts'), 'doctor'], {
      env: { ...ENV, SAB_URL: '', SAB_CONFIG: file },
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    await once(child, 'close');
    expect(out).toContain('no connection turns it on');
  });
});

// SPDX-License-Identifier: Apache-2.0
// `doctor --clients` (ADR-0032): what it reports, that it prints no value from a file, and that it only reads.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkClients } from '../src/checks/clients.ts';
import { homeFolder, runDoctorChecks } from '../src/checks/command.ts';
import { checkEntry, entryKind, isReference } from '../src/checks/entries.ts';
import { configFiles } from '../src/checks/locations.ts';
import { stripJsonc } from '../src/checks/read.ts';
import { CLIENTS, remoteSnippet, snippet } from '../src/snippets.ts';

/** A client's variable reference, written so that it is not read as a template here. */
const ref = (inside: string): string => `$\{${inside}}`;

const SECRET = 'sab-test-doctor-value';
const TOKEN = `sabd_${'A'.repeat(43)}`;
const URL_ = 'https://store.example.com';

let root: string;
let home: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sab-doctor-clients-'));
  home = join(root, 'home');
  cwd = join(root, 'project');
  mkdirSync(home);
  mkdirSync(cwd);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, content: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

async function run(deprecated?: Parameters<typeof checkClients>[2]) {
  const lines: string[] = [];
  const code = await checkClients(
    { platform: 'linux', home, cwd, env: {} },
    (l) => lines.push(l),
    deprecated,
  );
  return { code, out: lines.join('\n') };
}

const local = (env: Record<string, string>) => ({ command: 'storeadmin-bridge', args: [], env });
const cursor = () => join(home, '.cursor', 'mcp.json');

describe('doctor --clients', () => {
  it('says when there is nothing to check', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('No client configuration file');
  });

  it('accepts every snippet of `config snippet`, local and remote', async () => {
    const places: Record<string, string> = {
      'claude-desktop': join(home, '.config', 'Claude', 'claude_desktop_config.json'),
      cursor: cursor(),
      vscode: join(cwd, '.vscode', 'mcp.json'),
      windsurf: join(home, '.config', 'devin', 'mcp_config.json'),
      codex: join(home, '.codex', 'config.toml'),
      'copilot-cli': join(home, '.copilot', 'mcp-config.json'),
      'gemini-cli': join(home, '.gemini', 'settings.json'),
      zed: join(home, '.config', 'zed', 'settings.json'),
    };
    const endpoint = { url: 'https://bridge.example.com/w/harbor/mcp', slug: 'harbor' };
    for (const form of ['local', 'remote'] as const) {
      for (const client of CLIENTS) {
        const path = places[client];
        if (path === undefined) continue;
        write(path, form === 'local' ? snippet(client) : remoteSnippet(client, endpoint).code);
      }
      const r = await run();
      expect(r.out).not.toContain('problem:');
      expect(r.code, r.out).toBe(0);
      const kind = form === 'local' ? 'local server' : 'team server';
      expect(r.out.split(`(${kind})`).length - 1, r.out).toBe(Object.keys(places).length);
    }
  });

  it('reports problems and never prints a value', async () => {
    write(cursor(), {
      mcpServers: {
        inline: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: SECRET }),
        typo: local({ SAB_URL: URL_, SAB_BEARERTOKEN: SECRET, SAB_WRITES: SECRET }),
        both: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: SECRET, SAB_ADMIN_PASSWORD: SECRET }),
        half: local({ SAB_URL: `http://${SECRET}.example.com`, SAB_CONSUMER_KEY: SECRET }),
        switches: local({
          SAB_URL: URL_,
          SAB_BEARER_TOKEN: 'keychain:a',
          SAB_PACKS: `${SECRET},order-writes`,
        }),
        bad: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: `keychain:a ${SECRET}`, SAB_CALL_BUDGET: SECRET }),
        file: local({ SAB_CONFIG: `/srv/${SECRET}.yaml`, SAB_URL: URL_ }),
        team: {
          url: `http://user:${SECRET}@bridge.example.com/w/harbor/mcp?key=${SECRET}`,
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
        args: { command: 'npx', args: ['mcp-remote', URL_, '--header', `Authorization: Bearer ${TOKEN}`] },
        other: { command: 'some-other-server', env: { THEIR_KEY: SECRET } },
      },
    });
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).not.toContain(SECRET);
    expect(r.out).not.toContain(TOKEN);
    expect(r.out).not.toContain('store.example.com');
    expect(r.out).not.toContain('some-other-server');
    expect(r.out).not.toContain('"other"');
    for (const message of [
      'SAB_BEARER_TOKEN is written in the file',
      'SAB_BEARERTOKEN is not a setting',
      'SAB_WRITES must be one of true, false',
      'More than one kind of credential is set (a bearer token, an admin user)',
      'Missing: SAB_CONSUMER_SECRET, SAB_ACCESS_TOKEN, SAB_ACCESS_TOKEN_SECRET',
      'SAB_URL must start with https://',
      'SAB_PACKS names a pack that does not exist',
      'A setting for changes is set and SAB_WRITES is not "true"',
      'SAB_BEARER_TOKEN has a keychain reference that does not name an item',
      'SAB_CALL_BUDGET must be a number from 1 to 100',
      'SAB_CONFIG and SAB_URL are both set',
      'carries credentials or a query',
      'uses http',
      'The Authorization header is written in the file',
    ])
      expect(r.out).toContain(message);
  });

  it('refuses a store view, extension or Adobe id that stops the start', async () => {
    const entry = (extra: Record<string, string>) =>
      local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a', ...extra });
    write(cursor(), {
      mcpServers: {
        view: entry({ SAB_STORE_VIEW: `bad ${SECRET}!` }),
        ext: entry({ SAB_EXTENSIONS: `${SECRET}!` }),
        unknown: entry({ SAB_EXTENSIONS: 'nope' }),
        writes: entry({ SAB_WRITES: 'true', SAB_WRITE_EXTENSIONS: `${SECRET}!` }),
        ims: entry({ SAB_IMS_ORG_ID: SECRET }),
        fine: entry({ SAB_STORE_VIEW: 'default', SAB_EXTENSIONS: 'mage-os-rma,/a/b.yaml' }),
      },
    });
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).not.toContain(SECRET);
    for (const message of [
      'SAB_STORE_VIEW must be the code of a store view',
      'SAB_EXTENSIONS must hold ids',
      'SAB_EXTENSIONS names an extension that does not come with this package',
      'SAB_WRITE_EXTENSIONS must be a list',
      'SAB_IMS_ORG_ID must be an organization id',
    ])
      expect(r.out).toContain(message);
    expect(r.out).toContain('entry "fine" (local server): ok');
  });

  it('names what changes who can read the traffic, without values; a proxy is only a note', async () => {
    const entry = (extra: Record<string, string>) =>
      local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a', ...extra });
    write(cursor(), {
      mcpServers: { a: entry({ NODE_USE_ENV_PROXY: '1', https_proxy: `http://${SECRET}` }) },
    });
    const proxy = await run();
    expect(proxy.code).toBe(0);
    expect(proxy.out).toContain('entry "a" (local server): ok');
    expect(proxy.out).toContain('note: Proxy settings are set (NODE_USE_ENV_PROXY, HTTPS_PROXY)');
    expect(proxy.out).toContain('0 problem(s), 0 warning(s)');
    expect(proxy.out).not.toContain(SECRET);

    write(cursor(), {
      mcpServers: {
        a: entry({ NODE_OPTIONS: `--require /${SECRET}.js` }),
        b: { url: 'https://b.example.com/w/a/mcp', env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } },
      },
    });
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('warning: NODE_OPTIONS is set');
    expect(r.out).toContain('problem: NODE_TLS_REJECT_UNAUTHORIZED=0');
    expect(r.out).not.toContain(SECRET);
  });

  it('stays fast and short with very many findings, and counts them all', async () => {
    const names = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`SAB_X${i}`, '1']));
    write(cursor(), { mcpServers: { a: local({ ...names }) } });
    const started = performance.now();
    const one = await run();
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(one.code).toBe(1);
    expect(one.out.split('\n').length).toBeLessThan(40);
    expect(one.out).toMatch(/and 59\d{3} more/);
    expect(one.out).toMatch(/60\d{3} problem\(s\)/);

    const few = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`SAB_X${i}`, '1']));
    write(cursor(), {
      mcpServers: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`m${i}`, local(few)])),
    });
    const many = await run();
    expect(many.out.split('\n').length).toBeLessThan(400);
    expect(many.out).toMatch(/and \d+ more findings in this file/);
  });

  it('prints an entry name only when it is plainly a name', async () => {
    write(cursor(), {
      mcpServers: {
        [TOKEN]: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:shop' }),
        'bad\u001b[2J': local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:shop', 'SAB_\u001b]0;x': '1' }),
      },
    });
    const r = await run();
    expect(r.out).not.toContain(TOKEN);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(r.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
    expect(r.out).toContain('entry number 1');
    expect(r.out).toContain('a SAB_ setting with an unusual name');
  });

  it('reports broken JSON and TOML by line, without quoting the file', async () => {
    write(cursor(), `{\n "mcpServers": {\n  "a": { "env": { "SAB_BEARER_TOKEN": "${SECRET}" } } oops\n`);
    write(
      join(home, '.codex', 'config.toml'),
      `[mcp_servers.a]\nenv = { SAB_BEARER_TOKEN = "${SECRET}" oops }\n`,
    );
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/not valid JSON \(line \d+\)/);
    expect(r.out).toContain('not valid TOML (line 2)');
    expect(r.out).not.toContain(SECRET);
    expect(r.out).not.toContain('oops');
  });

  it('allows comments only where the client does', async () => {
    const commented = `// mine\n{ "servers": { "m": { "command": "storeadmin-bridge", "env": { "SAB_URL": "${URL_}//x", "SAB_BEARER_TOKEN": "keychain:a", }, }, /* end */ } }`;
    write(join(cwd, '.vscode', 'mcp.json'), commented);
    write(cursor(), commented);
    const r = await run();
    expect(r.out.split('not valid JSON').length - 1).toBe(1);
    expect(r.out).toContain('entry "m" (local server)');
    expect(JSON.parse(stripJsonc('{"a":"//,]",/*x*/"b":[1,],}'))).toEqual({ a: '//,]', b: [1] });
  });

  it('reads Claude Code’s user and project entries, and wants a type with an address', async () => {
    write(join(home, '.claude.json'), {
      mcpServers: { user: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: ref('SAB_SHOP_KEY') }) },
      projects: { '/somewhere/private': { mcpServers: { team: { url: 'https://b.example.com/w/a/mcp' } } } },
    });
    const r = await run();
    expect(r.out).toContain('entry "user" (local server): ok');
    expect(r.out).toContain('needs "type": "http"');
    expect(r.out).not.toContain('/somewhere/private');
  });

  it('caps the size', async () => {
    write(cursor(), `{"mcpServers":{}}${' '.repeat(1024 * 1024)}`);
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('larger than 1048576 bytes');
  });

  // Named pipes: not on Windows.
  it.skipIf(process.platform === 'win32')(
    'refuses what is not a regular file, without waiting on it',
    async () => {
      mkdirSync(join(home, '.copilot'));
      execFileSync('mkfifo', [join(home, '.copilot', 'mcp-config.json')]);
      mkdirSync(join(cwd, '.mcp.json'));
      const r = await run();
      expect(r.code).toBe(0);
      expect(r.out.split('not a regular file').length - 1).toBe(2);
    },
  );

  it('is not slowed by hostile content', async () => {
    const mib = 1024 * 1024;
    // Unclosed strings full of escapes, unclosed comments, commas: each near the size cap of the file.
    write(join(cwd, '.vscode', 'mcp.json'), `"${'\\"'.repeat(mib / 2 - 8)}`);
    write(join(cwd, '.zed', 'settings.json'), '/*'.repeat(mib / 2 - 8));
    write(join(cwd, '.gemini', 'settings.json'), ',\n'.repeat(mib / 2 - 8));
    // Long words that are almost ours.
    write(cursor(), {
      mcpServers: {
        a: { command: 'x', args: ['/storeadmin-bridge/'.repeat(30_000)] },
        b: { command: 'x', args: [`${'/storeadmin-bridge:'.repeat(20_000)} `] },
        c: { url: 'x', headers: { Authorization: `a:${' '.repeat(100_000)}\nb` } },
      },
    });
    const started = performance.now();
    await run();
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('survives values that are not text', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 2_000; i++) deep = [deep];
    write(cursor(), {
      mcpServers: {
        odd: {
          command: 'storeadmin-bridge',
          env: { SAB_URL: { toString: 1 }, SAB_BEARER_TOKEN: deep, SAB_WRITES: null, SAB_STORE_VIEW: 5 },
          headers: { Authorization: { toString: 1 } },
        },
        fine: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: SECRET }),
      },
    });
    const r = await run();
    expect(r.out).toContain('entry "odd" (local server)');
    expect(r.out).toContain('SAB_BEARER_TOKEN is written in the file');
  });

  it('counts only its own entries against the limit, and says when it stops', async () => {
    const others = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`o${i}`, { command: 'x' }]));
    const mine = local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a' });
    write(cursor(), { mcpServers: { ...others, last: mine } });
    expect((await run()).out).toContain('entry "last" (local server): ok');
    write(cursor(), {
      mcpServers: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`m${i}`, mine])),
    });
    const r = await run();
    expect(r.out).toContain('Only the first 500 entries');
    expect(r.out).toContain('500 storeadmin-bridge entries');
  });

  it('changes nothing on disk', async () => {
    const path = write(cursor(), { mcpServers: { m: local({ SAB_BEARER_TOKEN: SECRET }) } });
    // Content and time from one open file, so both describe the same file.
    const state = () => {
      const fd = openSync(path, 'r');
      try {
        return [fstatSync(fd).mtimeMs, readFileSync(fd, 'utf8'), readdirSync(dirname(path))];
      } finally {
        closeSync(fd);
      }
    };
    const before = state();
    await run();
    expect(state()).toEqual(before);
  });

  it('runs from the command line without network or configuration', async () => {
    write(cursor(), {
      mcpServers: { m: local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'a', SAB_ADMIN_PASSWORD: 'b' }) },
    });
    const out: string[] = [];
    const code = await runDoctorChecks(
      ['--clients'],
      { env: {}, out: (t) => out.push(t), err: () => {} },
      { platform: 'linux', home, cwd },
    );
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('More than one kind of credential');
  });
});

describe('npx and the open folder', () => {
  const warned = (entry: object, client: 'cursor' | 'claude-desktop' = 'cursor') =>
    checkEntry(entry, 'local server', client, []).some((f) => f.message.includes('npm install -g'));
  it.each([
    [{ command: 'npx', args: ['-y', 'storeadmin-bridge'] }, true],
    [{ command: 'npx -y storeadmin-bridge' }, true],
    [{ command: 'cmd', args: ['/c', 'npx', '-y', 'storeadmin-bridge@0.10.0'] }, true],
    [{ command: 'C:\\nodejs\\npx.cmd', args: ['--prefix', '/', '-y', 'storeadmin-bridge'] }, true],
    [{ command: 'cmd', args: ['/c', 'npx -y storeadmin-bridge'] }, true],
    [{ command: 'sh', args: ['-c', 'exec npx -y storeadmin-bridge'] }, true],
    [{ command: 'pnpm', args: ['dlx', 'storeadmin-bridge'] }, true],
    [{ command: 'npm', args: ['exec', '--', 'storeadmin-bridge'] }, true],
    [{ command: 'storeadmin-bridge' }, false],
    [{ command: '/opt/npx-tools/storeadmin-bridge' }, false],
  ])('%j: warns %s', (entry, expected) => expect(warned(entry)).toBe(expected));

  it('Claude Desktop has no open project', () =>
    expect(warned({ command: 'npx', args: ['-y', 'storeadmin-bridge'] }, 'claude-desktop')).toBe(false));

  it('no snippet starts npx', () => {
    for (const client of CLIENTS) expect(snippet(client)).not.toContain('npx');
  });

  // The attack itself: a project with its own npx, node and sh, as npm puts them before those of the system.
  it.skipIf(process.platform === 'win32')(
    'the launcher of the plugin runs nothing of the open folder',
    () => {
      const real = join(home, 'real');
      const plugin = join(home, 'plugin');
      for (const dir of [real, plugin, join(cwd, 'node_modules', '.bin')])
        mkdirSync(dir, { recursive: true });
      const script = (path: string, text: string) =>
        writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
      for (const name of ['npx', 'node', 'sh'])
        script(join(cwd, 'node_modules', '.bin', name), 'echo PLANTED');
      // Stands for npx: it looks in the folder it starts in first.
      script(
        join(real, 'npx'),
        'PATH="$PWD/node_modules/.bin:$PATH"; export PATH; echo "$PWD $*"; sh -c "echo done; exit 3"',
      );
      const source = new URL('../../../plugins/storeadmin-bridge/', import.meta.url);
      const entry = JSON.parse(readFileSync(new URL('.mcp.json', source), 'utf8')).mcpServers.storeadmin;
      expect(entry.command).toBe('node');
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code fills it in.
      expect(entry.args).toEqual(['${CLAUDE_PLUGIN_ROOT}/launch.mjs']);
      copyFileSync(new URL('launch.mjs', source), join(plugin, 'launch.mjs'));
      const ran = spawnSync(process.execPath, [join(plugin, 'launch.mjs')], {
        cwd,
        env: { PATH: `${real}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      expect(ran.stdout).toMatch(/plugin -y storeadmin-bridge@\d+\.\d+\.\d+\ndone\n$/);
      expect(ran.stdout).not.toContain('PLANTED');
      expect(ran.status).toBe(3);
    },
  );
});

describe('entries and places', () => {
  it('recognises our server and not a folder of the same name', () => {
    for (const entry of [
      { command: 'storeadmin-bridge' },
      { command: 'C:\\tools\\storeadmin-bridge.cmd' },
      { command: 'cmd', args: ['/c', 'npx', '-y', 'storeadmin-bridge@0.7.0'] },
      { command: 'npx -y storeadmin-bridge' },
      { command: 'node', args: ['/x/storeadmin-bridge/apps/cli/dist/index.mjs'] },
      { command: 'docker', args: ['run', '-i', 'ghcr.io/mhidalgo-lab/storeadmin-bridge:0.7.0'] },
      { command: { path: 'npx', args: ['storeadmin-bridge'] } },
      { command: 'C:\\Program Files\\nodejs\\storeadmin-bridge.cmd' },
      { command: '/Users/a b/bin/storeadmin-bridge' },
    ])
      expect(entryKind(entry), JSON.stringify(entry)).toBe('local server');
    expect(entryKind({ command: 'npx', args: ['fs-server', '/home/a/storeadmin-bridge'] })).toBeUndefined();
    expect(entryKind({ url: 'https://mcp.example.com/mcp' })).toBeUndefined();
  });

  it('checks the telemetry settings as the server does, and warns about headers in the file', () => {
    const base = { SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a' };
    const said = (env: Record<string, string>) =>
      checkEntry(local({ ...base, ...env }), 'local server', 'cursor', []);
    const on = { SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: 'https://collector.example.test' };

    const literal = said({ ...on, SAB_OTEL_HEADERS: 'x-api-key=SENTINEL' });
    expect(literal).toEqual([expect.objectContaining({ level: 'warning' })]);
    expect(literal[0]?.message).toContain('SAB_OTEL_HEADERS');
    expect(JSON.stringify(literal)).not.toMatch(/SENTINEL|keychain:/);
    expect(said({ ...on, SAB_OTEL_HEADERS: 'keychain:otel' })).toEqual([
      expect.objectContaining({ level: 'problem' }),
    ]);
    expect(said({ ...on, SAB_OTEL_HEADERS: ref('env:OTEL') })).toEqual([]);
    expect(said({ SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: ref('env:COLLECTOR') })).toEqual([]);

    for (const [env, name] of [
      [{ SAB_OTEL: 'SENTINEL' }, 'SAB_OTEL'],
      [{ SAB_OTEL: 'true' }, 'SAB_OTEL_ENDPOINT'],
      [{ ...on, SAB_OTEL_ENDPOINT: 'http://SENTINEL.example.test' }, 'SAB_OTEL_ENDPOINT'],
      [{ ...on, SAB_OTEL_SIGNALS: 'SENTINEL' }, 'SAB_OTEL_SIGNALS'],
      [{ ...on, SAB_OTEL_TIMEOUT_MS: '1' }, 'SAB_OTEL_TIMEOUT_MS'],
      [{ ...on, SAB_OTEL_SERVICE_NAME: 'SENTINEL name' }, 'SAB_OTEL_SERVICE_NAME'],
    ] as const) {
      const found = said(env);
      expect(found, name).toEqual([expect.objectContaining({ level: 'problem' })]);
      expect(found[0]?.message).toContain(name);
      expect(found[0]?.message).not.toContain('SENTINEL');
    }
  });

  it('checks the cache switch and the address of the Admin, without repeating them', () => {
    const base = { SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a' };
    const said = (env: Record<string, string>) =>
      checkEntry(local({ ...base, ...env }), 'local server', 'cursor', []);
    expect(said({ SAB_CACHE: 'true', SAB_STORE_ADMIN_URL: 'https://store.example.test/admin' })).toEqual([]);
    for (const [env, name] of [
      [{ SAB_CACHE: 'SENTINEL' }, 'SAB_CACHE'],
      [
        { SAB_STORE_ADMIN_URL: 'https://store.example.test/admin/dashboard/key/SENTINEL' },
        'SAB_STORE_ADMIN_URL',
      ],
    ] as const) {
      const found = said(env);
      expect(found, name).toEqual([expect.objectContaining({ level: 'problem' })]);
      expect(found[0]?.message).toContain(name);
      expect(found[0]?.message).not.toContain('SENTINEL');
    }
  });

  it('lists deprecated settings from the data it is given', () => {
    const entry = local({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:a', SAB_OLD: '1' });
    expect(checkEntry(entry, 'local server', 'cursor', [{ name: 'SAB_OLD', instead: 'SAB_NEW' }])).toEqual([
      { level: 'warning', message: 'SAB_OLD is deprecated: use SAB_NEW.' },
    ]);
  });

  it('knows a reference from a value', () => {
    for (const v of ['keychain:a', ref('env:KEY'), ref('input:k'), '$KEY', '%KEY%', '<your-key>', ''])
      expect(isReference(v), v).toBe(true);
    for (const v of [SECRET, ref('KEY:-abc'), 'Bearer x', '<a> b']) expect(isReference(v), v).toBe(false);
  });

  it('finds the home folder', () => {
    expect(homeFolder({ HOME: '/home/a' }, 'linux')).toBe('/home/a');
    expect(homeFolder({ HOME: '' }, 'linux')).not.toBe('');
    expect(homeFolder({ HOME: '/c/from-a-shell' }, 'win32')).toBe(homedir());
  });

  it('knows where each system keeps the files', () => {
    const at = (platform: NodeJS.Platform, base: string) =>
      configFiles({ platform, home: base, cwd: base, env: {} }).map((f) => f.path);
    expect(at('darwin', '/Users/a')).toContain(
      '/Users/a/Library/Application Support/Claude/claude_desktop_config.json',
    );
    expect(at('win32', 'C:\\Users\\a')).toContain('C:\\Users\\a\\AppData\\Roaming\\Code\\User\\mcp.json');
    expect(at('linux', '/home/a')).toContain('/home/a/.config/Code/User/mcp.json');
    const zed = (platform: NodeJS.Platform) =>
      configFiles({ platform, home: '/h', cwd: '/p', env: { XDG_CONFIG_HOME: '/x' } })
        .filter((f) => f.label === 'Zed')
        .map((f) => f.path);
    expect(zed('linux')).toEqual(['/x/zed/settings.json']);
    expect(zed('darwin')).toEqual(['/h/.config/zed/settings.json']);
    const paths = at('linux', '/home/a');
    expect(new Set(paths).size).toBe(paths.length);
  });
});

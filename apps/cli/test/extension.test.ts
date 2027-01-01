// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, type Env, loadConfig } from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { extension } from '../src/extension/index.ts';
import { BUNDLED, bundledFile, loadExtensions } from '../src/extension/load.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-extension-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const CRON = readFileSync(bundledFile('cronjob-manager'), 'utf8');
const write = (name: string, text: string): string => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const own = write('own.yaml', CRON.replace('id: cronjob-manager', 'id: my-cron'));
const ENV = {
  SAB_URL: 'https://store.example.com',
  SAB_CONSUMER_KEY: 'k',
  SAB_CONSUMER_SECRET: 's',
  SAB_ACCESS_TOKEN: 't',
  SAB_ACCESS_TOKEN_SECRET: 'ts',
  SAB_STATE_DIR: dir,
};
const load = async (env: Env) => loadExtensions(loadConfig(env));
const problem = async (env: Env): Promise<string> => {
  try {
    await load(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('accepted');
};
async function command(...argv: string[]) {
  const lines: string[] = [];
  const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  return { code: await extension(argv, { env: ENV, io, fetch: store }), text: lines.join('\n') };
}
/** Has the cron module, but its jobs may not be read. */
const store = async (url: string): Promise<Response> => {
  const { pathname: path } = new URL(url);
  const answer = (): [number, unknown] => {
    if (path.endsWith('/schema'))
      return [200, { paths: { '/V1/cronmanager/schedules': { get: {} }, '/V1/orders': { get: {} } } }];
    if (path.endsWith('/V1/modules')) return [200, ['EthanYehuda_CronjobManager', 'Magefan_Blog']];
    if (path === '/graphql') return [200, { data: { __typename: 'Query' } }];
    if (path.endsWith('/storeViews')) return [200, [{ code: 'default' }]];
    if (/bridge-check/.test(path)) return [404, { message: 'none' }];
    return [200, { items: [], total_count: 0 }];
  };
  const [status, body] = answer();
  return new Response(JSON.stringify(body), { status });
};

describe('configuration', () => {
  it('ships every extension of the repository', () => {
    expect(readdirSync(new URL('../../../extensions/', import.meta.url)).sort()).toEqual([...BUNDLED].sort());
  });

  it('turns on what the environment names, bundled or a file', async () => {
    const r = await load({ ...ENV, SAB_EXTENSIONS: `cronjob-manager, ${own}` });
    expect(r.switched.connections[0]?.extensions).toEqual(['cronjob-manager', 'my-cron']);
    expect(r.registry.pack('my-cron')?.tools).toHaveLength(2);
    expect((await load(ENV)).loaded).toEqual([]);
    expect((await load(ENV)).available.map((e) => e.id).sort()).toEqual([...BUNDLED].sort());
  });

  it('turns on per connection what the file names, with paths next to it', async () => {
    const yaml = [
      'extensions: [cronjob-manager, ./own.yaml]',
      'connections:',
      '  a: { url: https://a.example.com, admin: { username: jane }, extensions: [my-cron] }',
      '  b: { url: https://b.example.com, admin: { username: jane } }',
    ].join('\n');
    const r = await load({ SAB_CONFIG: write('config.yaml', yaml) });
    expect(r.switched.connections.map((c) => c.extensions)).toEqual([['my-cron'], undefined]);
    const unknown = write('unknown.yaml', yaml.replace('[my-cron]', '[nope]'));
    expect(await problem({ SAB_CONFIG: unknown })).toMatch(/connections\.a\.extensions has "nope"/);
  });

  it('holds a pinned extension to its digest', async () => {
    const digest = (await load({ ...ENV, SAB_EXTENSIONS: own })).loaded[0]?.digest;
    expect((await load({ ...ENV, SAB_EXTENSIONS: `${own}#${digest}` })).loaded).toHaveLength(1);
    const changed = write('changed.yaml', readFileSync(own, 'utf8').replace('Lists every', 'Lists each'));
    expect(await problem({ ...ENV, SAB_EXTENSIONS: `${changed}#${digest}` })).toMatch(/it changed/);
    expect(await problem({ ...ENV, SAB_EXTENSIONS: `${own}#sha256:12` })).toMatch(/64 hex digits/);
  });

  it('takes a # in a path, and a comma at the end', async () => {
    mkdirSync(join(dir, 'C#'));
    const file = write(join('C#', 'own.yaml'), readFileSync(own, 'utf8'));
    expect((await load({ ...ENV, SAB_EXTENSIONS: `${file},` })).loaded).toHaveLength(1);
  });

  it.each([
    ['an unknown id', 'nope', /does not come with this package/],
    ['a relative path', 'own.yaml', /full path/],
    ['another kind of file', '/etc/passwd', /paths of \.yaml files/],
    ['a missing file', join(dir, 'missing.yaml'), /cannot be read/],
    ['the same one twice', 'cronjob-manager,cronjob-manager', /registered twice/],
  ])('refuses %s', async (_what, value, message) => {
    expect(await problem({ ...ENV, SAB_EXTENSIONS: value })).toMatch(message);
  });

  it('refuses a tool list that would fill the conversation', async () => {
    const files = Array.from({ length: 25 }, (_, i) =>
      write(`many-${i}.yaml`, CRON.replace('id: cronjob-manager', `id: cron-${i}`)),
    );
    expect(await problem({ ...ENV, SAB_EXTENSIONS: files.join(',') })).toMatch(/60000 is the most/);
  });
});

describe('commands', () => {
  it('check shows what an extension reads, says and is', async () => {
    const r = await command('check', own);
    expect(r.code).toBe(0);
    for (const part of [
      /sha256:[0-9a-f]{64}/,
      /GET \/V1\/cronmanager\/jobs/,
      /my_cron_list_jobs\(\[limit\]/,
      /Adds 2/,
    ])
      expect(r.text).toMatch(part);
    // What it was pinned to, as the configuration writes it.
    const digest = /sha256:[0-9a-f]{64}/.exec(r.text)?.[0];
    expect((await command('check', `${own}#${digest}`)).code).toBe(0);
    expect((await command('check', `${own}#sha256:${'0'.repeat(64)}`)).text).toMatch(
      /not the pinned version/,
    );
    expect((await command('check', write('bad.yaml', 'id: x'))).code).toBe(1);
    // A change can show a text of the store when it fails: whoever reviews it has to see where that comes from.
    const writes = `apiVersion: storeadmin-bridge/v1
id: demo
version: 1.0.0
title: Demo, unofficial
operations:
  close:
    rest: POST /V1/demo/{id}/close
    params: { id: { type: integer } }
    body: { done: { value: true } }
    answer: { error: errors }
tools:
  close:
    title: Close demo
    description: Close one demo record of the store, named by its id.
    operation: close
    storeScope: hidden
    write: { scope: all }
`;
    expect((await command('check', write('writes.yaml', writes))).text).toContain('failure in errors');
    expect((await command('nope')).code).toBe(2);
  });

  it('check shows everything the model reads, and where labels and failures come from', async () => {
    const blog = (await command('check', 'magefan-blog')).text;
    expect(blog).toMatch(/find_by: sent as type\. One of search, category.* What the value is\./);
    expect(blog).toMatch(/filled in by the server: store_id \(store_view\)/);
    expect(blog).toMatch(/failure in error, shown/);
    const rma = (await command('check', 'mage-os-rma')).text;
    expect(rma).toMatch(/status_id_label: label of statuses, where entity_id is status_id/);
    expect(rma).toMatch(/shows: .*status_id_label/);
  });

  it('check says first what an extension can change, and every key it sends', async () => {
    const r = await command('check', 'mage-os-rma');
    expect(r.text.indexOf('CAN CHANGE THE STORE')).toBeLessThan(r.text.indexOf('Reads:'));
    for (const part of [
      /mage_os_rma_add_return_comment: POST \/V1\/rma\/\{rmaId\}\/comments/,
      /sends comment\.comment: the argument comment/,
      /sends comment\.author_type: always "admin"/,
      /box of its own when visible_to_customer is true/,
      /warning .*CHANGES the store/,
    ])
      expect(r.text).toMatch(part);
  });

  it('check never sends a write to a store', async () => {
    const sent: string[] = [];
    const lines: string[] = [];
    const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
    const listing = async (url: string, init?: RequestInit): Promise<Response> => {
      sent.push(init?.method ?? 'GET');
      const path = new URL(url).pathname;
      if (path.endsWith('/schema'))
        return new Response(
          JSON.stringify({
            paths: { '/V1/rma/{rmaId}/comments': { get: {}, post: {} }, '/V1/orders': { get: {} } },
          }),
        );
      if (path.endsWith('/V1/modules')) return new Response('["MageOS_RMA"]');
      return store(url);
    };
    await extension(['check', 'mage-os-rma', 'default'], { env: ENV, io, fetch: listing });
    expect(lines.join('\n')).toMatch(
      /ok .*POST \/V1\/rma\/\{rmaId\}\/comments: listed by the store\. A write is never tried/,
    );
    expect(sent.filter((m) => m !== 'GET' && m !== 'POST')).toEqual([]);
    // The one POST is the GraphQL look of the profile.
    expect(sent.filter((m) => m === 'POST').length).toBeLessThanOrEqual(1);
  });

  it('check fails when the store does not answer, even if nothing could be tried', async () => {
    const lines: string[] = [];
    const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
    const down = async () => new Response('{"message":"no"}', { status: 401 });
    expect(await extension(['check', own, 'default'], { env: ENV, io, fetch: down })).toBe(1);
    expect(lines.join('\n')).toMatch(/problem .*SAB_UPSTREAM_AUTH/);
    expect(await extension(['check', own, 'default'], { env: {}, io })).toBe(2);
    expect(lines.at(-1)).toMatch(/No store is configured/);
  });

  it('check tries it on a store, and tells a missing permission from a missing module', async () => {
    const r = await command('check', 'cronjob-manager', 'default');
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/ok {6}cronjob-manager: GET \/V1\/cronmanager\/schedules/);
    expect(r.text).toMatch(
      /problem .*cronmanager\/jobs: the credential has no permission.*cronjob_manager_list_jobs/,
    );
    expect((await command('check', 'mage-os-rma', 'default')).text).toMatch(
      /does not have the module MageOS_RMA/,
    );
  });

  it('doctor covers the extensions that are on and names those that could be', async () => {
    const lines: string[] = [];
    const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
    await doctor(undefined, { env: { ...ENV, SAB_EXTENSIONS: 'cronjob-manager' }, io, fetch: store });
    expect(lines.join('\n')).toMatch(/cronjob-manager: GET \/V1\/cronmanager\/schedules/);
    expect(lines.join('\n')).not.toMatch(/"cronjob-manager" can read it/);
    expect(lines.join('\n')).toMatch(/has Magefan_Blog: the extension "magefan-blog" can read it/);
  });
});

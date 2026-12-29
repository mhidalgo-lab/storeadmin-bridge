// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseExtension } from '@storeadmin-bridge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { init } from '../src/extension/init.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-init-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ENV = {
  SAB_URL: 'https://store.example.com',
  SAB_CONSUMER_KEY: 'k',
  SAB_CONSUMER_SECRET: 's',
  SAB_ACCESS_TOKEN: 't',
  SAB_ACCESS_TOKEN_SECRET: 'ts',
  SAB_STATE_DIR: dir,
};
const SCHEMA = {
  paths: {
    '/V1/warranty/claims/{id}': {
      get: {
        tags: ['acmeWarrantyClaimRepositoryV1'],
        parameters: [{ name: 'id', in: 'path', type: 'integer' }],
        responses: { 200: { schema: { $ref: '#/definitions/claim' } } },
      },
    },
    '/V1/cronmanager/jobs': { get: { tags: ['ethanYehudaCronjobManagerScheduleManagementV1'] } },
  },
  definitions: { claim: { properties: { entity_id: { type: 'integer' } } } },
};
const MODULES = ['Acme_Warranty', 'EthanYehuda_CronjobManager', 'Magento_Sales'];

const store =
  (schema: [number, unknown] = [200, SCHEMA], modules: [number, unknown] = [200, MODULES]) =>
  async (url: string): Promise<Response> => {
    const [status, body] = new URL(url).pathname.endsWith('/schema') ? schema : modules;
    return new Response(JSON.stringify(body), { status });
  };

async function run(args: string[], fetch = store()) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
  const code = await init(args, { env: ENV, io, fetch });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('extension init --from-store', () => {
  it('lists the modules with endpoints and marks those a bundled extension reads', async () => {
    const r = await run(['--from-store']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Acme_Warranty +1$/m);
    expect(r.out).toMatch(/EthanYehuda_CronjobManager +1 {2}covered by the extension cronjob-manager/);
    expect(r.out).toContain('--module <module>');
    expect(r.out).not.toContain('Magento_Sales');
  });

  it('prints a draft, and nothing else, for one module', async () => {
    const r = await run(['--from-store', 'default', '--module', 'acme_warranty']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('rest: GET /V1/warranty/claims/{id}');
    expect(r.out).toMatch(/^# Draft for Acme_Warranty/);
    expect((await parseExtension(r.out)).extension).toBeUndefined();
  });

  it('writes a file that is not there yet, and never replaces one', async () => {
    const file = join(dir, 'acme.yaml');
    const args = ['--from-store', '--module', 'Acme_Warranty', '--out', file];
    expect((await run(args)).code).toBe(0);
    expect(readFileSync(file, 'utf8')).toContain('description: TODO');
    writeFileSync(file, 'mine');
    const again = await run(args);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/exists already/);
    expect(readFileSync(file, 'utf8')).toBe('mine');
  });

  it('explains a schema that cannot be read', async () => {
    const r = await run(['--from-store'], store([500, { message: 'broken' }]));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/One module .* can break it[\s\S]*webapi\.xml/);
  });

  it('says so when the list of modules cannot be read', async () => {
    const r = await run(['--from-store'], store(undefined, [403, {}]));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/list of modules could not be read/);
  });

  it.each([
    [[]],
    [['--from-store', 'a', 'b']],
    [['--from-store', '--out', 'x.yaml']],
    [['--from-store', '--module']],
    [['--from-store', 'nope']],
  ])('refuses %j', async (args) => {
    expect((await run(args)).code).toBe(2);
  });

  it('does not repeat a module it does not know', async () => {
    const r = await run(['--from-store', '--module', 'No_Such']);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('No_Such');
  });
});

// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${NAME} is the syntax of a reference in the file.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, type Env, loadConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const file = (yaml: string): string => {
  const path = join(dir, `${files++}.yaml`);
  writeFileSync(path, yaml);
  return path;
};
const OAUTH = {
  SAB_CONSUMER_KEY: 'key-1',
  SAB_CONSUMER_SECRET: 'secret-1',
  SAB_ACCESS_TOKEN: 'token-1',
  SAB_ACCESS_TOKEN_SECRET: 'token-secret-1',
};
const URL_ = { SAB_URL: 'https://store.example.com/' };
const problem = (env: Env): string => {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('accepted');
};

describe('environment', () => {
  it('starts without a store', () => {
    expect(loadConfig({ PATH: '/bin' })).toMatchObject({ connections: [], defaultConnection: undefined });
  });

  it('reads an integration and hides its values', () => {
    const c = loadConfig({
      ...URL_,
      ...OAUTH,
      SAB_STORE_VIEW: 'fr',
      SAB_PACKS: 'catalog, orders',
      SAB_CUSTOMER_DATA: 'true',
    });
    expect(c.defaultConnection).toBe('default');
    expect(c.connections[0]).toMatchObject({
      url: 'https://store.example.com',
      platform: 'self-managed',
      credential: { kind: 'oauth' },
      storeView: 'fr',
      packs: ['catalog', 'orders'],
      customerData: true,
    });
    expect(JSON.stringify(c)).not.toMatch(/key-1|secret-1|token-1/);
  });

  it('reads an admin user, with or without a password', () => {
    const c = loadConfig({ ...URL_, SAB_ADMIN_USERNAME: 'jane' });
    expect(c.connections[0]?.credential).toEqual({ kind: 'admin', username: 'jane' });
    expect(c.connections[0]?.customerData).toBe(false);
  });

  it('starts without a credential, so that whoami can say what is missing', () => {
    const empty = Object.fromEntries(Object.keys(OAUTH).map((k) => [k, '']));
    expect(loadConfig({ ...URL_, ...empty }).connections[0]?.credential).toBeUndefined();
  });

  const SAAS = { SAB_URL: 'https://na1.api.commerce.adobe.com/AbC123/' };
  const IMS = {
    SAB_IMS_CLIENT_ID: 'client-id-1',
    SAB_IMS_CLIENT_SECRET: 'secret-1',
    SAB_IMS_ORG_ID: 'ORG00001@AdobeOrg',
  };

  it('knows a Cloud Service store by its address', () => {
    for (const more of [{}, { SAB_PLATFORM: 'saas' }]) {
      const c = loadConfig({ ...SAAS, ...IMS, ...more });
      expect(c.connections[0]).toMatchObject({
        url: 'https://na1.api.commerce.adobe.com/AbC123',
        platform: 'saas',
        credential: { kind: 'ims', clientId: 'client-id-1', orgId: 'ORG00001@AdobeOrg' },
      });
      expect(JSON.stringify(c)).not.toContain('secret-1');
    }
    expect(loadConfig(SAAS).connections[0]?.credential).toBeUndefined();
  });

  it.each<[string, Env, RegExp]>([
    [
      'a platform the address denies',
      { ...URL_, ...OAUTH, SAB_PLATFORM: 'saas' },
      /SAB_PLATFORM does not fit/,
    ],
    ['the other way round', { ...SAAS, ...IMS, SAB_PLATFORM: 'self-managed' }, /SAB_PLATFORM does not fit/],
    ['an integration there', { ...SAAS, ...OAUTH }, /only takes an Adobe credential: SAB_IMS_CLIENT_ID/],
    ['an Adobe credential elsewhere', { ...URL_, ...IMS }, /only for Adobe Commerce as a Cloud Service/],
    ['half a credential', { ...SAAS, ...IMS, SAB_IMS_ORG_ID: '' }, /Missing: SAB_IMS_ORG_ID\./],
    ['a bad organization', { ...SAAS, ...IMS, SAB_IMS_ORG_ID: 'secret-1' }, /SAB_IMS_ORG_ID must be/],
    ['a bad client id', { ...SAAS, ...IMS, SAB_IMS_CLIENT_ID: 'secret-1\nx: y' }, /SAB_IMS_CLIENT_ID is not/],
    ['an address without a tenant', { ...IMS, SAB_URL: 'https://na1.api.commerce.adobe.com' }, /tenant id/],
    ['an address with /V1', { ...IMS, SAB_URL: `${SAAS.SAB_URL}V1` }, /tenant id/],
  ])('refuses %s', (_what, env, message) => {
    const text = problem(env);
    expect(text).toMatch(message);
    expect(text).not.toMatch(/key-1|secret-1|token-1/);
  });

  it.each<[string, Env, RegExp]>([
    ['an unknown name', { ...URL_, ...OAUTH, SAB_COSTUMER_DATA: 'x' }, /SAB_COSTUMER_DATA/],
    ['no address', OAUTH, /SAB_URL is missing/],
    ['plain http', { ...OAUTH, SAB_URL: 'http://store.example.com' }, /SAB_URL must start with https/],
    ['a missing value', { ...URL_, ...OAUTH, SAB_ACCESS_TOKEN: '' }, /Missing: SAB_ACCESS_TOKEN\./],
    ['two credentials', { ...URL_, ...OAUTH, SAB_ADMIN_USERNAME: 'jane' }, /more than one kind/],
    ['a password alone', { ...URL_, SAB_ADMIN_PASSWORD: 'pw' }, /SAB_ADMIN_USERNAME is missing/],
    ['a bad switch', { ...URL_, ...OAUTH, SAB_CUSTOMER_DATA: 'yes' }, /SAB_CUSTOMER_DATA must be one of/],
    ['a bad limit', { SAB_CALL_BUDGET: '101' }, /SAB_CALL_BUDGET must be a number/],
  ])('refuses %s', (_what, env, message) => {
    const text = problem(env);
    expect(text).toMatch(message);
    expect(text).not.toMatch(/key-1|secret-1|token-1/);
  });
});

it('reads an Adobe credential from the file, with the secret only as a reference', () => {
  const yaml = (secret: string) => `
connections:
  cloud:
    url: https://na1.api.commerce.adobe.com/AbC123
    ims: { client_id: client-id-1, client_secret: "${secret}", org_id: "\${ORG}" }
`;
  const env = { CLOUD_SECRET: 'secret-1', ORG: 'ORG00001@AdobeOrg' };
  const c = loadConfig({ ...env, SAB_CONFIG: file(yaml('${CLOUD_SECRET}')) }).connections[0];
  expect(c?.credential).toMatchObject({ kind: 'ims', clientId: 'client-id-1', orgId: 'ORG00001@AdobeOrg' });
  expect(problem({ ...env, SAB_CONFIG: file(yaml('secret-1')) })).toMatch(
    /cloud\.ims\.client_secret must be a ref/,
  );
});

describe('file', () => {
  const TWO = `
default: staging
connections:
  staging:
    url: https://staging.example.com
    integration: { consumer_key: "\${K}", consumer_secret: "\${S}", access_token: "\${T}", access_token_secret: "\${TS}" }
    packs: [catalog]
  local:
    url: http://localhost:8480
    admin: { username: jane, password: "\${SAB_LOCAL_PW}" }
    store_view: default
    customer_data: true
`;
  const values = { K: 'key-1', S: 'secret-1', T: 'token-1', TS: 'token-secret-1', SAB_LOCAL_PW: 'pw-1' };

  it('reads named connections; a referenced SAB_ name is known', () => {
    const c = loadConfig({ SAB_CONFIG: file(TWO), ...values });
    expect(c.defaultConnection).toBe('staging');
    expect(c.connections.map((x) => [x.name, x.credential?.kind])).toEqual([
      ['staging', 'oauth'],
      ['local', 'admin'],
    ]);
  });

  it('has no default when there are several and none is named', () => {
    expect(
      loadConfig({ SAB_CONFIG: file(TWO.replace('default: staging', '')), ...values }).defaultConnection,
    ).toBeUndefined();
  });

  it.each<[string, string, Env, RegExp]>([
    ['a secret written in it', TWO.replace('"${K}"', 'plain-value'), {}, /consumer_key must be a reference/],
    ['a reference that is not set', TWO, { K: '' }, /refers to K, which is not set/],
    [
      'an unknown key',
      TWO.replace('packs:', 'pack:'),
      {},
      /connections\.staging has an unknown setting: pack\./,
    ],
    ['an unknown default', TWO.replace('default: staging', 'default: other'), {}, /default must be/],
    ['a bad name', TWO.replace('  local:', '  "Lo cal":'), {}, /connection name/],
    ['broken YAML', 'connections: [', {}, /not valid YAML/],
    ['aliases', `a: &a x\nconnections: *a`, {}, /aliases/],
    ['nothing', '', {}, /must hold settings/],
    ['connection settings next to it', TWO, { SAB_URL: 'https://a.example' }, /Remove SAB_URL/],
  ])('refuses %s', (_what, yaml, env, message) => {
    const text = problem({ SAB_CONFIG: file(yaml), ...values, ...env });
    expect(text).toMatch(message);
    expect(text).not.toMatch(/key-1|secret-1|token-1|plain-value/);
  });

  it('refuses a file that is not there, without its path', () => {
    expect(problem({ SAB_CONFIG: join(dir, 'missing.yaml') })).toBe('The file in SAB_CONFIG cannot be read.');
  });
});

describe('changes', () => {
  const ON = { ...URL_, ...OAUTH, SAB_WRITES: 'true' };
  const SAAS = {
    SAB_URL: 'https://na1.api.commerce.adobe.com/AbC123/',
    SAB_IMS_CLIENT_ID: 'client-id-1',
    SAB_IMS_CLIENT_SECRET: 'secret-1',
    SAB_IMS_ORG_ID: 'ORG00001@AdobeOrg',
    SAB_WRITES: 'true',
  };

  it('are off unless switched on', () => {
    expect(loadConfig({ ...URL_, ...OAUTH }).connections[0]?.writes).toBeUndefined();
    expect(loadConfig({ ...ON, SAB_WRITES: 'false' }).connections[0]?.writes).toBeUndefined();
    expect(loadConfig(ON).connections[0]?.writes).toEqual({});
  });

  it('take their limits from the environment', () => {
    expect(loadConfig(ON).writeLimits).toEqual({ perDay: 20, priceChangePct: 20 });
    expect(
      loadConfig({ ...ON, SAB_WRITE_LIMIT: '1000', SAB_WRITE_PRICE_CHANGE_PCT: '1' }).writeLimits,
    ).toEqual({ perDay: 1000, priceChangePct: 1 });
    for (const [name, value] of [
      ['SAB_WRITE_LIMIT', '0'],
      ['SAB_WRITE_LIMIT', '1001'],
      ['SAB_WRITE_PRICE_CHANGE_PCT', '51'],
      ['SAB_WRITES', 'yes'],
    ] as const)
      expect(problem({ ...ON, [name]: value })).toContain(name);
  });

  it('name the extensions that may change something', () => {
    expect(loadConfig({ ...ON, SAB_WRITE_EXTENSIONS: 'acme-tickets, other' }).connections[0]?.writes).toEqual(
      {
        extensions: ['acme-tickets', 'other'],
      },
    );
    expect(problem({ ...ON, SAB_WRITE_EXTENSIONS: './tickets.yaml' })).toContain('SAB_WRITE_EXTENSIONS');
  });

  it('refuse a setting that would do nothing', () => {
    for (const name of ['SAB_WRITES_EXPERIMENTAL', 'SAB_WRITE_EXTENSIONS'])
      expect(problem({ ...ON, SAB_WRITES: 'false', [name]: 'true' })).toContain(
        'does nothing without SAB_WRITES',
      );
  });

  it('need a second switch on Cloud Service', () => {
    expect(problem(SAAS)).toContain('SAB_WRITES_EXPERIMENTAL');
    expect(loadConfig({ ...SAAS, SAB_WRITES_EXPERIMENTAL: 'true' }).connections[0]?.writes).toEqual({
      experimental: true,
    });
  });

  it('are set for each connection of a file', () => {
    const yaml = `
default: a
connections:
  a: { url: https://a.example.com, admin: { username: jane }, writes: true, write_extensions: [acme-tickets] }
  b: { url: https://b.example.com, admin: { username: jane } }
`;
    const c = loadConfig({ SAB_CONFIG: file(yaml) });
    expect(c.connections.map((x) => x.writes)).toEqual([{ extensions: ['acme-tickets'] }, undefined]);
    expect(problem({ SAB_CONFIG: file(yaml.replace('writes: true, ', '')) })).toContain('write_extensions');
    // A pack that would do nothing.
    expect(problem({ ...URL_, ...OAUTH, SAB_PACKS: 'orders,order-writes' })).toContain('SAB_WRITES');
    expect(problem({ SAB_CONFIG: file(yaml.replace('writes: true', 'writes: "true"')) })).toContain('writes');
  });
});

describe('the query cache', () => {
  it('is off unless SAB_CACHE says so, also beside a file', () => {
    expect(loadConfig(URL_).cache).toBeUndefined();
    expect(loadConfig({ ...URL_, SAB_CACHE: 'false' }).cache).toBeUndefined();
    expect(loadConfig({ SAB_CACHE: 'true' }).cache).toBe(true);
    expect(problem({ SAB_CACHE: 'yes' })).toMatch(/SAB_CACHE must be one of/);
  });
});

describe('the address of the Admin', () => {
  it('is read from the environment and the file, and checked', () => {
    const env = { ...URL_, ...OAUTH, SAB_STORE_ADMIN_URL: 'https://admin.example.com/backend/' };
    expect(loadConfig(env).connections[0]?.storeAdminUrl).toBe('https://admin.example.com/backend');
    expect(loadConfig({ ...URL_, ...OAUTH }).connections[0]).not.toHaveProperty('storeAdminUrl');
    expect(problem({ ...env, SAB_STORE_ADMIN_URL: 'http://admin.example.com' })).toMatch(
      /^SAB_STORE_ADMIN_URL must start with https/,
    );
    const yaml = (address: string) =>
      file(`connections:
  one:
    url: https://store.example.com
    store_admin_url: ${address}
    integration:
      bearer_token: \${T}
`);
    const ok = loadConfig({ SAB_CONFIG: yaml('https://store.example.com/admin'), T: 'x' });
    expect(ok.connections[0]?.storeAdminUrl).toBe('https://store.example.com/admin');
    expect(problem({ SAB_CONFIG: yaml('https://a:b@store.example.com'), T: 'x' })).toMatch(
      /^connections\.one\.store_admin_url must not contain/,
    );
  });
});

describe('MCP Tasks', () => {
  it('are off unless SAB_TASKS says so', () => {
    expect(loadConfig({ ...URL_ }).tasks).toBeUndefined();
    expect(loadConfig({ ...URL_, SAB_TASKS: 'false' }).tasks).toBeUndefined();
    expect(loadConfig({ ...URL_, SAB_TASKS: 'true' }).tasks).toBe(true);
    expect(problem({ SAB_TASKS: 'yes' })).toMatch(/SAB_TASKS must be one of/);
  });
});

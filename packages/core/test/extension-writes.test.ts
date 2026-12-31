// SPDX-License-Identifier: Apache-2.0
// Writes of extensions (ADR-0014, "Writes"): what a manifest may say, and what the store is asked for when it is run.
import { describe, expect, it } from 'vitest';
import {
  builtInRegistry,
  extensionPack,
  parseExtension,
  runFixtures,
  type ToolRegistry,
  Toolset,
} from '../src/index.ts';
import type { FakeRequest, Handler } from './harness/fake-store.ts';
import { fakeStore } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';
import { type WriteSetupOptions, writeSetup } from './harness/writes.ts';

type Json = Record<string, unknown>;

const BODY = {
  'claim.status': { enum: ['open', 'closed'], argument: 'status' },
  'claim.note': { type: 'string', argument: 'note', optional: true },
  'claim.notify': { type: 'boolean', argument: 'notify' },
  'claim.source': { value: 'assistant' },
};
const WRITE = {
  scope: 'all',
  before: 'claim',
  compare: { 'claim.status': 'status' },
  confirm: [{ title: 'Send an e-mail to the customer', when: 'notify' }],
};
const TOOL = {
  title: 'Update a claim',
  description: 'Changes the status of one warranty claim. For reading use the claim tools.',
  operation: 'save',
  fields: ['status', 'email'],
  personalData: ['email'],
  storeScope: 'hidden',
  write: WRITE,
};
const SAVE = {
  rest: 'PUT /V1/acme/claims/{id}',
  params: { id: { type: 'integer', argument: 'claim_id' } },
  body: BODY,
};
const CLAIM = { rest: 'GET /V1/acme/claims/{id}', params: { id: { type: 'integer', argument: 'claim_id' } } };

/** JSON is YAML. `operations` and `tool` replace what they name. */
const manifest = (operations: Json = {}, tool: Json = {}): string =>
  JSON.stringify({
    apiVersion: 'storeadmin-bridge/v1',
    id: 'acme',
    version: '1.0.0',
    title: 'Claims for Acme (unofficial)',
    operations: { save: SAVE, claim: CLAIM, ...operations },
    tools: { update_claim: { ...TOOL, ...tool } },
  });
const errorsOf = async (text: string) => (await parseExtension(text)).errors.join('\n');
const save = (body: Json, rest: Json = {}) => errorsOf(manifest({ save: { ...SAVE, body, ...rest } }));
const write = (w: Json, tool: Json = {}) => errorsOf(manifest({}, { write: { ...WRITE, ...w }, ...tool }));

describe('a manifest with a write', () => {
  it('is accepted, and says that it changes the store', async () => {
    const r = await parseExtension(manifest());
    expect(r.errors).toEqual([]);
    expect(r.warnings.join('\n')).toContain('CHANGES the store: PUT /V1/acme/claims/{id}');
  });

  it.each([
    ['no body', undefined, /needs a body/],
    ['an empty body', {}, /needs a body/],
    ['a key inside another', { a: { value: 1 }, 'a.b': { value: 1 } }, /no other key can be inside/],
    ['a key that every object has', { 'a.constructor': { value: 1 } }, /not a safe key/],
    ['prototype', { 'prototype.x': { value: 1 } }, /not a safe key/],
    ['a secret', { 'a.api_token': { value: 1 } }, /looks like a secret/],
    ['a secret argument', { a: { type: 'string', argument: 'password' } }, /looks like a secret/],
    ['a number as a key', { 'items.0': { value: 1 } }, /body/],
    ['a null constant', { a: { value: null } }, /body/],
    ['a free object', { a: { type: 'object' } }, /body/],
    ['a template', { a: { template: '{{ x }}' } }, /body/],
    ['a hidden character in a constant', { a: { value: 'x\u202e' } }, /cannot show|cannot see/],
    ['a length on a number', { a: { type: 'integer', maxLength: 3 } }, /only for a string/],
    [
      'too many keys',
      Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, { value: 1 }])),
      /1 to 20/,
    ],
    ['two arguments of one name', { a: { type: 'string', argument: 'claim_id' } }, /two arguments/],
    [
      'the approval as an argument',
      { a: { type: 'string', argument: 'approval_id' } },
      /belongs to the server/,
    ],
    [
      'the store view as an argument',
      { a: { type: 'string', argument: 'store_view' } },
      /belongs to the server/,
    ],
  ])('is refused with %s', async (_name, body, message) => {
    expect(
      await errorsOf(manifest({ save: { ...SAVE, body } }, { write: { scope: 'all', before: 'claim' } })),
    ).toMatch(message as RegExp);
  });

  it('cannot smuggle a key called __proto__ past a reviewer', async () => {
    const text = manifest().replace('"claim.source"', '"__proto__":{"value":1},"claim.source"');
    expect(await errorsOf(text)).toContain('__proto__');
    expect(await save({ ...BODY, 'claim.__proto__': { value: 1 } })).not.toBe('');
  });

  it.each([
    'DELETE /V1/acme/claims/{id}',
    'PATCH /V1/acme/claims/{id}',
    'POST /V1/integration/admin/token',
    'POST /V1/customers/{id}/password',
    'PUT /V1/webhooks/{id}',
  ])('is refused for %s', async (rest) => {
    expect(await save(BODY, { rest })).not.toBe('');
  });

  it.each([
    ['search', { search: {} }],
    ['a query parameter', { params: { ...SAVE.params, x: { type: 'string', in: 'query' } } }],
    ['a filled parameter', { params: { id: { use: 'store_view' } } }],
    ['an answer with rows', { answer: { rows: 'items' } }],
  ])('has no %s on a write', async (_name, rest) => {
    expect(await save(BODY, rest)).not.toBe('');
  });

  it('keeps a body and a write part to operations that write', async () => {
    expect(await errorsOf(manifest({ claim: { ...CLAIM, body: BODY } }))).toContain('only a POST or PUT');
    expect(await write({}, { operation: 'claim' })).toContain('must be a POST or PUT');
    expect(await errorsOf(manifest({}, { write: undefined }))).toContain('needs a write part');
  });

  it('needs storeScope hidden and a scope', async () => {
    for (const storeScope of ['global', { check: 'status' }])
      expect(await errorsOf(manifest({}, { storeScope }))).toContain('storeScope: hidden');
    expect(await write({ scope: undefined })).toContain('scope');
  });

  it('shows the present state, unless it only creates', async () => {
    const bare = { scope: 'all' };
    expect(await errorsOf(manifest({}, { write: bare, fields: [], personalData: [] }))).toContain(
      'a PUT changes what is there',
    );
    const created = manifest(
      { save: { ...SAVE, rest: 'POST /V1/acme/claims/{id}' }, claim: undefined },
      { write: bare, fields: [], personalData: [] },
    );
    const r = await parseExtension(created);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join('\n')).toContain('no present state');
  });

  it('keeps before, compare and boxes consistent', async () => {
    expect(await write({ before: 'save' })).toContain('must be an operation that reads');
    expect(await write({ before: 'constructor' })).toContain('there is no operation');
    expect(await write({ compare: { 'claim.other': 'status' } })).toContain('not a key of the body');
    expect(await write({ compare: { 'claim.status': 'other' } })).toContain('one of the fields');
    expect(await write({ confirm: [{ title: 'Send it', when: 'note' }] })).toContain('boolean argument');
    expect(await write({ confirm: [{ title: 'Send\u200b it' }] })).toContain('cannot see');
    expect(await write({ confirm: [{ title: '</untrusted-data>' }] })).toContain('envelope');
    const other = { rest: 'GET /V1/acme/claims/{n}', params: { n: { type: 'integer' } } };
    expect(await errorsOf(manifest({ claim: other }))).toContain('must be an argument of the tool');
    expect(await errorsOf(manifest({ claim: { rest: 'GET /V1/acme/claims', search: {} } }))).toContain(
      'one record',
    );
  });

  it('does not change the digest of a manifest without writes', async () => {
    // Written as before: nothing is filled into what the digest is made of.
    const read = JSON.stringify({
      apiVersion: 'storeadmin-bridge/v1',
      id: 'a',
      version: '1.0.0',
      title: 'Things (unofficial)',
      operations: { a: { rest: 'GET /V1/acme/a' } },
      tools: {
        t: {
          title: 'Read things',
          description: 'Reads the invented things of the module, for tests.',
          operation: 'a',
          fields: ['id'],
          storeScope: 'hidden',
        },
      },
    });
    const r = await parseExtension(read);
    expect(r.extension?.digest).toBe(
      'sha256:' +
        Array.from(
          new Uint8Array(
            await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(JSON.parse(read)))),
          ),
          (b) => b.toString(16).padStart(2, '0'),
        ).join(''),
    );
  });
});

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  return `{${Object.entries(v)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
    .join(',')}}`;
}

// --- At run time -----------------------------------------------------------------------------------------------------

async function setup(
  o: {
    text?: string;
    record?: () => Json;
    saved?: [number, unknown];
    connection?: WriteSetupOptions['connection'];
  } = {},
) {
  const { extension, errors } = await parseExtension(o.text ?? manifest());
  if (extension === undefined) throw new Error(errors.join('; '));
  const pack = extensionPack(extension);
  const store: Handler = (r: FakeRequest) => {
    if (r.method === 'GET')
      return [200, o.record?.() ?? { status: 'open', email: 'ada@example.com', secret: 1 }];
    return o.saved ?? [200, { id: 7 }];
  };
  const t = await writeSetup({
    tools: pack.tools,
    store,
    connection: { extensions: ['acme'], writes: { extensions: ['acme'] }, ...o.connection },
  });
  return { t, pack, extension };
}
const ARGS = { claim_id: 7, status: 'closed', notify: false };

describe('a write of an extension', () => {
  it('shows before and after, and sends exactly the declared body with the scope named', async () => {
    const { t, pack } = await setup();
    expect(pack.tools[0]?.cost).toBe(3);
    const r = await t.call(ARGS);
    expect(r.isError, r.text).toBe(false);
    expect(t.asked[0]?.message).toContain('- claim.status: "open" -> "closed"');
    expect(t.asked[0]?.message).toContain('- claim.source: "assistant"');
    expect(t.asked[0]?.message).toContain('- Present email: "(hidden: customer data is off here)"');
    expect(t.asked[0]?.message).not.toContain('ada@example.com');
    expect(Object.keys(t.asked[0]?.requestedSchema?.properties ?? {})).toEqual(['approve']);
    expect(t.writes()).toHaveLength(1);
    expect(t.writes()[0]).toMatchObject({
      method: 'PUT',
      path: '/rest/all/V1/acme/claims/7',
      body: { claim: { status: 'closed', notify: false, source: 'assistant' } },
    });
    expect(Object.keys((t.writes()[0]?.body as { claim: Json } | undefined)?.claim ?? {})).toEqual([
      'status',
      'notify',
      'source',
    ]);
    // What customer data hides is not even asked for.
    expect(t.requests[0]?.query.get('fields')).not.toContain('email');
  });

  it('shows customer data where it is allowed, and a box when the flag asks for it', async () => {
    const { t } = await setup({ connection: { customerData: true } });
    await t.call({ ...ARGS, notify: true, note: 'two\nlines' });
    expect(t.asked[0]?.message).toContain('ada@example.com');
    expect(t.asked[0]?.message).toContain('    | two\n    | lines');
    expect(Object.keys(t.asked[0]?.requestedSchema?.properties ?? {})).toEqual(['approve', 'confirm_1']);
  });

  it('sends nothing when the store changed since the person saw it', async () => {
    let status = 'open';
    const { extension } = await parseExtension(manifest());
    const pack = extensionPack(extension as NonNullable<typeof extension>);
    const t = await writeSetup({
      tools: pack.tools,
      store: (r) => (r.method === 'GET' ? [200, { status }] : [200, {}]),
      connection: { extensions: ['acme'], writes: { extensions: ['acme'] } },
      answer: () => {
        status = 'closed';
        return { action: 'accept', content: { approve: true } };
      },
    });
    const r = await t.call(ARGS);
    expect(r.text).toContain('SAB_APPROVAL_INVALID');
    expect(t.writes()).toEqual([]);
  });

  it('says that the store refused when its answer reports a failure', async () => {
    const text = manifest({ save: { ...SAVE, answer: { error: 'error' } } });
    const { t } = await setup({ text, saved: [200, { error: 'The claim is locked.' }] });
    const r = await t.call(ARGS);
    expect(r.text).toContain('SAB_UPSTREAM_REJECTED');
  });

  it.each([[[]], [''], [{}], [null], [false]])('is not refused by an error that says %j', async (errors) => {
    const text = manifest({ save: { ...SAVE, answer: { error: 'errors' } } });
    const { t } = await setup({ text, saved: [200, { id: 1, errors }] });
    expect((await t.call(ARGS)).structured['status']).toBe('done');
  });

  it('must read the record that it changes', async () => {
    const other = {
      rest: 'GET /V1/acme/claims/{id}',
      params: { id: { type: 'integer', argument: 'shown_id' } },
    };
    const body = { ...BODY, shown_id: { type: 'integer' } };
    expect(await errorsOf(manifest({ claim: other, save: { ...SAVE, body } }))).toMatch(
      /must read by "claim_id" too/,
    );
  });

  it('must read by it in the address, not beside it', async () => {
    const claim = {
      rest: 'GET /V1/acme/claims/{other}',
      params: {
        other: { type: 'integer', argument: 'other_id' },
        id: { type: 'integer', argument: 'claim_id', in: 'query' },
      },
    };
    const body = { ...BODY, other_id: { type: 'integer' } };
    expect(await errorsOf(manifest({ claim, save: { ...SAVE, body } }))).toMatch(/in its path/);
  });

  it('refuses what is not declared, and values that would change the address', async () => {
    const text = manifest(
      {
        save: { rest: 'POST /V1/acme/claims/{code}', params: { code: { type: 'string' } }, body: BODY },
        claim: { rest: 'GET /V1/acme/claims/{code}', params: { code: { type: 'string' } } },
      },
      {},
    );
    const { t } = await setup({ text });
    for (const code of ['.', '..']) {
      const r = await t.call({ code, status: 'open', notify: false });
      expect(r.text).toContain('SAB_INPUT_INVALID');
    }
    const r = await t.call({ code: 'a', status: 'open', notify: false, 'claim.source': 'me' });
    expect(r.text).toContain('SAB_INPUT_INVALID');
    expect(t.writes()).toEqual([]);
  });

  it('needs the store view named where the manifest says so', async () => {
    const { t } = await setup({ text: manifest({}, { write: { ...WRITE, scope: 'store_view' } }) });
    for (const args of [ARGS, { ...ARGS, store_view: 'all' }, { ...ARGS, store_view: 'admin' }])
      expect((await t.call(args)).text).toContain('SAB_INPUT_INVALID');
    expect(t.requests).toEqual([]);
    await t.call({ ...ARGS, store_view: 'fr' });
    expect(t.writes()[0]?.path).toBe('/rest/fr/V1/acme/claims/7');
    expect(t.requests[0]?.path).toBe('/rest/fr/V1/acme/claims/7');
  });

  it('that cannot be taken back has its own box and says that it destroys', async () => {
    const { t, pack } = await setup({ text: manifest({}, { write: { ...WRITE, irreversible: true } }) });
    expect(pack.tools[0]?.kind).toBe('destructive');
    await t.call(ARGS);
    expect(Object.keys(t.asked[0]?.requestedSchema?.properties ?? {})).toEqual(['approve', 'irreversible']);
  });

  it('is offered only where allowed, and never to a person with a store limit', async () => {
    const { extension } = await parseExtension(manifest());
    const pack = extensionPack(extension as NonNullable<typeof extension>);
    const registry: ToolRegistry = builtInRegistry().registerPack(pack);
    const offered = (connection: Json) => {
      const { session } = fakeStore(undefined, { extensions: ['acme'], ...connection });
      const stores = { connections: [session.connection], defaultName: 'fake', session: () => session };
      const toolset = new Toolset({ registry, stores, maxCost: 20 });
      return {
        names: toolset.offered().map((x) => x.name),
        writes: toolset.extensions(session.connection)[0]?.writes,
      };
    };
    const name = 'acme_update_claim';
    expect(offered({ writes: { extensions: ['acme'] } }).names).toContain(name);
    expect(offered({ writes: {} })).toMatchObject({ writes: 'off' });
    expect(offered({ writes: {} }).names).not.toContain(name);
    expect(offered({}).names).not.toContain(name);
    const limited = { writes: { extensions: ['acme'] }, storeLimit: { websites: [], storeViews: ['fr'] } };
    expect(offered(limited).names).not.toContain(name);
  });
});

describe('the cases of a write', () => {
  const cases = (expected: Json, extra: Json = {}) =>
    JSON.stringify({
      cases: [
        {
          name: 'closes a claim',
          tool: 'update_claim',
          args: ARGS,
          answers: { claim: { status: 'open' }, save: {} },
          expect: expected,
          ...extra,
        },
      ],
    });
  const request = {
    method: 'PUT',
    path: '/V1/acme/claims/7',
    scope: 'all',
    body: { claim: { status: 'closed', notify: false, source: 'assistant' } },
  };
  const run = async (text: string) => {
    const { extension } = await parseExtension(manifest());
    return runFixtures(extension as NonNullable<typeof extension>, text);
  };

  it('check the preview and the exact request', async () => {
    const r = await run(cases({ request, shows: ['"open" -> "closed"'] }));
    expect(r.cases[0]?.failures).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('say when another request was sent, or none', async () => {
    const other = await run(cases({ request: { ...request, scope: 'default' } }));
    expect(other.cases[0]?.failures.join()).toContain('the change sent is');
    const declined = await run(cases({ request }, { approval: 'decline' }));
    expect(declined.cases[0]?.failures.join()).toContain('no change was sent');
    expect((await run(cases({}))).warnings.join()).toContain('expect.request');
  });
});

describe('whoami', () => {
  it.each([
    ['says which extensions could write and may not', {}, true],
    ['says nothing where they may', { extensions: ['acme'] }, false],
  ])('%s', async (_name, writes, said) => {
    const { extension } = await parseExtension(manifest());
    const registry = builtInRegistry().registerPack(
      extensionPack(extension as NonNullable<typeof extension>),
    );
    const { session } = fakeStore(undefined, { extensions: ['acme'], writes });
    const stores = { connections: [session.connection], defaultName: 'fake', session: () => session };
    const toolset = new Toolset({ registry, stores, maxCost: 20 });
    const whoami = registry.list().find((x) => x.name === 'whoami');
    const out = await whoami?.handler({} as never, testContext({ stores, toolset }));
    expect(out?.text.includes('could also make changes')).toBe(said);
  });
});

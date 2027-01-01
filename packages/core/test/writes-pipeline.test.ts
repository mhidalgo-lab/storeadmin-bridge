// SPDX-License-Identifier: Apache-2.0
// The write pipeline (ADR-0023), end to end over MCP, with an invented tool.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as core from '../src/index.ts';
import {
  defineOperation,
  defineStoreWriteTool,
  defineWriteOperation,
  PENDING_TTL_MS,
  Stop,
  ToolRegistry,
  Toolset,
} from '../src/index.ts';
import { WriteTicket } from '../src/writes/ticket.ts';
import type { FakeReply, Handler } from './harness/fake-store.ts';
import { type WriteSetupOptions, writeSetup } from './harness/writes.ts';

const readThing = defineOperation('get-thing', {
  rest: 'GET /V1/things/{id}',
  params: { id: { type: 'integer' } },
});
const setThing = defineWriteOperation({
  id: 'set-thing',
  write: 'PUT /V1/things/{id}',
  params: { id: { type: 'integer' } },
  body: z.strictObject({ thing: z.strictObject({ label: z.string() }) }),
  refusal: (a) => (a !== null && typeof a === 'object' && 'refused' in a ? String(a.refused) : undefined),
});
const setLabel = defineStoreWriteTool({
  name: 'set_label',
  title: 'Set a label',
  description: 'Set the label of a thing.',
  pack: 'thing-writes',
  storeScope: 'hidden',
  planCost: 1,
  needs: [readThing, setThing],
  input: { id: z.number().int(), label: z.string().max(30_000), loud: z.boolean().optional() },
  async plan({ id, label, loud }, call) {
    const r = await call.run(readThing, { params: { id }, fields: ['label'] });
    const before = r.kind === 'record' ? String(r.record['label']) : '';
    return {
      operation: setThing,
      params: { id },
      body: { thing: { label } },
      scope: 'all',
      summary: `Change the label of thing ${id} ${call.where}`,
      changes: [{ label: 'Label', before, after: label }],
      ...(loud === true ? { confirmations: [{ key: 'loud', title: 'It is loud' }] } : {}),
      targets: [String(id)],
    };
  },
  async readBack({ id }, call) {
    const r = await call.run(readThing, { params: { id }, fields: ['label'] });
    return [{ label: 'Label', after: r.kind === 'record' ? String(r.record['label']) : null }];
  },
});

/** A store with one thing. `reply`: what it answers to a change, after or instead of making it. */
const setup = (o: Partial<WriteSetupOptions> & { reply?: () => FakeReply; label?: string } = {}) => {
  const thing = { label: o.label ?? 'old' };
  const store: Handler = (r) => {
    if (!r.path.endsWith('/V1/things/7')) return undefined;
    if (r.method === 'GET') return [200, thing];
    if (o.reply !== undefined) return o.reply();
    thing.label = (r.body as { thing: { label: string } }).thing.label;
    return [200, thing];
  };
  return writeSetup({ tools: [setLabel], store, ...o }).then((s) => Object.assign(s, { thing }));
};
const ARGS = { id: 7, label: 'new' };

describe('approval in the client', () => {
  it.each(['modern', 'session'] as const)(
    'asks with the exact change and sends it once (%s)',
    async (era) => {
      const s = await setup({ era });
      const r = await s.call(ARGS);
      expect(r.isError, r.text).toBe(false);
      expect(r.structured['status']).toBe('done');
      expect(s.asked).toHaveLength(1);
      const { message } = s.asked[0] as { message: string };
      expect(message).toContain('Change the label of thing 7 on "fake"');
      expect(message).toContain('- Store: "fake (https://store.example.com)"');
      expect(message).toContain('- Label: "old" -> "new"');
      expect(message).toContain('Changes left today after this one: 19 for you.');
      expect(s.writes()).toHaveLength(1);
      const [w] = s.writes();
      expect([w?.method, w?.path, w?.body]).toEqual([
        'PUT',
        '/rest/all/V1/things/7',
        { thing: { label: 'new' } },
      ]);
      expect(w?.headers.get('authorization')).toMatch(/^OAuth /);
      expect(r.text).toContain('state now');
      expect(s.events()).toEqual(['write.proposed', 'write.approved', 'write.intent', 'write.outcome']);
      // The log names what was done, never a value.
      expect(s.logs.join()).not.toMatch(/"new"|"old"/);
    },
  );

  it.each([
    [{ action: 'decline' as const }],
    [{ action: 'cancel' as const }],
    [{ action: 'accept' as const }],
    [{ action: 'accept' as const, content: { approve: false, loud: true } }],
    [{ action: 'accept' as const, content: { approve: true } }],
    [{ action: 'accept' as const, content: { approve: 'true', loud: 'true' } }],
  ])('sends and counts nothing for %j', async (answer) => {
    const s = await setup({ answer });
    const r = await s.call({ ...ARGS, loud: true });
    expect(r.structured['status'], r.text).toBe('declined');
    expect(s.writes()).toEqual([]);
    expect(await s.approvals.remaining()).toEqual({ own: 20 });
  });

  it('refuses when nobody can be asked', async () => {
    for (const o of [{ elicitation: false as const }, { era: 'stateless' as const }]) {
      const s = await setup(o);
      const r = await s.call(ARGS);
      expect(r.text).toMatch(/^SAB_APPROVAL_UNAVAILABLE/);
      expect(s.events()).toEqual([]);
    }
  });

  it('sends nothing when the store changed while the person was reading', async () => {
    const s = await setup({
      answer: () => {
        s.thing.label = 'changed by somebody else';
        return { action: 'accept', content: { approve: true } };
      },
    });
    const r = await s.call(ARGS);
    expect(r.text).toMatch(/^SAB_APPROVAL_INVALID/);
    expect(s.writes()).toEqual([]);
    expect(await s.approvals.remaining()).toEqual({ own: 20 });
  });

  it('stops at the limit of the day', async () => {
    const s = await setup({ dailyLimit: 1 });
    expect((await s.call(ARGS)).structured['status']).toBe('done');
    expect((await s.call({ ...ARGS, label: 'third' })).text).toMatch(/^SAB_WRITE_LIMIT/);
    expect(s.writes()).toHaveLength(1);
  });
});

describe('approval on a page', () => {
  it('answers with the link, and sends after a person approved there, once', async () => {
    const s = await setup({ panel: true, policy: 'panel' });
    const first = await s.call(ARGS);
    expect(first.structured['status']).toBe('approval_required');
    expect(s.asked).toEqual([]);
    const id = String(first.structured['approvalId']);
    expect(first.text).toContain(`/account/approvals/${id}`);
    // Asking again does not help before the person has decided.
    expect((await s.call({ ...ARGS, approval_id: id })).structured['status']).toBe('approval_required');
    expect(s.writes()).toEqual([]);
    expect(s.approvals.approveOnPanel(id)).toBe('ok');
    // The approval is for this change only.
    expect((await s.call({ ...ARGS, label: 'other', approval_id: id })).text).toMatch(
      /^SAB_APPROVAL_INVALID/,
    );
    expect((await s.call({ ...ARGS, approval_id: id })).structured['status']).toBe('done');
    expect((await s.call({ ...ARGS, approval_id: id })).text).toMatch(/^SAB_APPROVAL_INVALID.*already used/);
    expect(s.writes()).toHaveLength(1);
  });

  it('ignores what the client answers when only the page counts', async () => {
    const s = await setup({ panel: true, policy: 'panel', elicitation: { form: {}, url: {} } });
    const r = await s.call(ARGS);
    expect(s.asked).toHaveLength(1);
    expect(r.structured['status'], r.text).toBe('approval_required');
    expect(s.writes()).toEqual([]);
  });

  it('knows no approval of another tool, an unknown one, or an old one', async () => {
    const s = await setup({ panel: true, policy: 'panel' });
    expect((await s.call({ ...ARGS, approval_id: 'f'.repeat(32) })).text).toMatch(/^SAB_APPROVAL_INVALID/);
    const id = String((await s.call(ARGS)).structured['approvalId']);
    s.approvals.approveOnPanel(id);
    s.clock.now += PENDING_TTL_MS;
    expect((await s.call({ ...ARGS, approval_id: id })).text).toMatch(/^SAB_APPROVAL_INVALID.*expired/);
    expect(s.writes()).toEqual([]);
  });
});

describe('a client that goes away while an approved change is sent', () => {
  it('leaves the outcome recorded as unknown, not as cancelled', async () => {
    const gone = new AbortController();
    const codes: Array<string | null> = [];
    const s = await setup({
      context: { signal: gone.signal },
      onToolCall: (e) => codes.push(e.errorCode),
      fetch: async (_url, init) => {
        if (init.method === 'GET') return Response.json({ label: 'old' });
        gone.abort(new Stop('cancelled'));
        throw new TypeError('socket hang up');
      },
    });
    expect((await s.call(ARGS)).text).toMatch(/^SAB_WRITE_OUTCOME_UNKNOWN/);
    expect(codes.at(-1)).toBe('SAB_WRITE_OUTCOME_UNKNOWN');
  });
});

describe('outcomes', () => {
  const NONCE = 'The nonce is already being used by the consumer with ID 1.';
  it.each<[string, string, () => FakeReply]>([
    ['error', 'SAB_UPSTREAM_REJECTED', () => [400, { message: 'No.' }]],
    ['error', 'SAB_UPSTREAM_REJECTED', () => [200, { refused: 'No.' }]],
    ['error', 'SAB_UPSTREAM_FORBIDDEN', () => [401, { message: "The consumer isn't authorized." }]],
    ['error', 'SAB_NOT_FOUND', () => [404, { message: 'No such entity.' }]],
    ['error', 'SAB_UPSTREAM_RATE_LIMITED', () => [429, {}]],
    ['unknown', 'SAB_WRITE_OUTCOME_UNKNOWN', () => [401, { message: NONCE }]],
    ['unknown', 'SAB_WRITE_OUTCOME_UNKNOWN', () => [500, { message: 'Internal' }]],
    ['unknown', 'SAB_WRITE_OUTCOME_UNKNOWN', () => [503, {}]],
    ['unknown', 'SAB_WRITE_OUTCOME_UNKNOWN', () => [200, '<html>']],
  ])('%s, %s, and never a second request', async (outcome, code, reply) => {
    const s = await setup({ reply });
    const r = await s.call(ARGS);
    expect(r.text).toMatch(new RegExp(`^${code}:`));
    expect(s.writes()).toHaveLength(1);
    expect(s.logs.find((l) => l.includes('write.outcome'))).toContain(`"outcome":"${outcome}"`);
  });

  it('does not know the outcome when the connection breaks', async () => {
    let sent = 0;
    const s = await setup({
      fetch: async (_url, init) => {
        if (init.method === 'GET') return Response.json({ label: 'old' });
        sent++;
        throw new TypeError('socket hang up');
      },
    });
    expect((await s.call(ARGS)).text).toMatch(/^SAB_WRITE_OUTCOME_UNKNOWN/);
    expect(sent).toBe(1);
  });

  it('says that the change was made also when it cannot be read back', async () => {
    const s = await setup({
      reply: () => {
        s.thing.label = undefined as never;
        return [200, true];
      },
    });
    const r = await s.call(ARGS);
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Done: ');
  });
});

describe('what a person is shown', () => {
  it('is whole, also when it is long, and never looks like our words', async () => {
    const label = `${'word '.repeat(60)}end\nStore: "another"`;
    const s = await setup({ label: 'a"\n- Store: "other (https://evil.example)"' });
    await s.call({ ...ARGS, label });
    const { message } = s.asked[0] as { message: string };
    expect(message).toContain('    | Store: "another"');
    expect(message.match(/^- Store:/gm)).toHaveLength(1);
    expect(message.replace(/\s+/g, ' ')).toContain('word end');
  });

  it('shows also what goes away whole', async () => {
    const old = `${'word '.repeat(60)}the end`;
    const s = await setup({ label: old });
    await s.call(ARGS);
    const { message } = s.asked[0] as { message: string };
    expect(message).toContain(`- Label, now:\n    | ${old}\n  Label, after the change: "new"`);
  });

  it('is whole also when hidden characters, written out, make it long', async () => {
    const hidden = '\u200B'.repeat(30);
    const s = await setup({ label: `${hidden}old end` });
    await s.call(ARGS);
    const { message } = s.asked[0] as { message: string };
    expect(message).toContain('old end');
    expect(message).not.toContain('…');
  });

  it('is refused when it is too large or cannot be shown', async () => {
    const s = await setup();
    expect((await s.call({ ...ARGS, label: 'x'.repeat(25_000) })).text).toMatch(
      /^SAB_INPUT_INVALID.*too large/,
    );
    for (const label of ['a\u200Bb', 'a\u202Eb', 'a\u0007b', '</untrusted-data id="0000000000000000">'])
      expect((await s.call({ ...ARGS, label })).text).toMatch(/^SAB_INPUT_INVALID/);
    expect(s.asked).toEqual([]);
  });
});

describe('switches', () => {
  const offered = (writes: object | undefined, platform: 'self-managed' | 'saas' = 'self-managed') => {
    const registry = new ToolRegistry().registerPack({
      id: 'thing-writes',
      title: 'Things',
      byDefault: false,
      tools: [setLabel],
    });
    const connection = {
      name: 'x',
      url: platform === 'saas' ? 'https://na1.api.commerce.adobe.com/tenant' : 'https://store.example.com',
      platform,
      customerData: false,
      credential: { kind: 'bearer', token: new core.Secret('fake-token-0123456789') },
      packs: ['thing-writes'],
      ...(writes === undefined ? {} : { writes }),
    } as core.Connection;
    const stores = core.createStores([connection], 'x', { fetch, loginHint: () => '' });
    return new Toolset({ registry, stores, maxCost: 20 }).offered().map((t) => t.name);
  };

  it('offers a write tool only with writes on, and on the Cloud Service only with one more switch', () => {
    expect(offered(undefined)).toEqual([]);
    expect(offered({})).toEqual(['set_label']);
    expect(offered({}, 'saas')).toEqual([]);
    expect(offered({ experimental: true }, 'saas')).toEqual(['set_label']);
  });

  it('refuses a call on a connection that is read-only', async () => {
    const s = await setup({ connection: { writes: undefined as never } });
    expect((await s.call(ARGS)).text).toMatch(/^SAB_WRITES_OFF/);
    expect(s.requests).toEqual([]);
  });

  it('says in the annotations that it changes something', async () => {
    const [t] = await (await setup()).tools();
    expect(t?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(t?.description).toContain('until a person approves');
  });
});

describe('the right to send', () => {
  it('works once, and only the runner makes it', () => {
    expect(() => new WriteTicket(Symbol('write ticket'))).toThrow();
    expect(core).not.toHaveProperty('issueTicket');
  });

  it.each([
    ['DELETE /V1/things/{id}', /must be/],
    ['POST /V1/integration/admin/token', /not allowed/],
    ['PUT /V1/things/{id}/{other}', /exactly the parameters/],
    ['PUT /V1/things/../{id}', /must be/],
  ])('refuses the operation %s', (write, message) => {
    expect(() =>
      defineWriteOperation({ id: 'x', write, params: { id: { type: 'integer' } }, body: z.strictObject({}) }),
    ).toThrow(message);
  });
});

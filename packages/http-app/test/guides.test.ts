// SPDX-License-Identifier: Apache-2.0
// Prompts and resources over HTTP (ADR-0021): by the tools of the person, and in the audit by name.
import { RESOURCES } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMITS } from '../src/index.ts';
import { type TestApp, testApp } from './helpers.ts';

const textOf = (r: { messages: unknown[] }) => (r.messages[0] as { content: { text: string } }).content.text;

let t: TestApp;
afterEach(() => t.close());

describe('prompts and resources', () => {
  it('follow the grant, and a prompt that was given is audited without its values', async () => {
    t = await testApp();
    const w = await t.addWorkspace('harbor');
    const all = await t.person(w);
    const small = await t.person(w, { packs: ['catalog', 'diagnostics'] });
    const client = await t.connect('harbor', all.token);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual([
      'investigate-order',
      'why-not-visible',
      'daily-check',
    ]);
    const got = await client.getPrompt({ name: 'investigate-order', arguments: { order_number: 'NR-7731' } });
    const text = textOf(got);
    expect(text).toContain('"NR-7731"');
    expect(text).toContain('get_order');
    const limited = await t.connect('harbor', small.token);
    const theirs = await limited.getPrompt({
      name: 'investigate-order',
      arguments: { order_number: '1' },
    });
    expect(textOf(theirs)).not.toContain('get_order');
    await expect(limited.getPrompt({ name: 'daily-check' })).rejects.toThrow();
    await expect(limited.getPrompt({ name: 'NR-7731 <b>' })).rejects.toThrow();
    await expect(
      client.getPrompt({ name: 'investigate-order', arguments: { order_number: 'NR-7731'.repeat(20) } }),
    ).rejects.toThrow();
    const rows = await t.audit();
    expect(rows.map((r) => [r.action, r.outcome, r.argNames ?? []])).toEqual(
      expect.arrayContaining([
        ['prompts.get.investigate-order', 'ok', ['order_number']],
        ['prompts.get.daily-check', 'refused', []],
        ['prompts.get.(unknown)', 'refused', []],
        ['prompts.get.investigate-order', 'error', []],
      ]),
    );
    expect(rows).toHaveLength(5);
    expect(JSON.stringify(rows)).not.toContain('NR-7731');
    expect(t.requests.filter((r) => /orders/.test(r.path))).toEqual([]);
  });

  it('are the same texts for a person with a store limit', async () => {
    t = await testApp();
    const p = await t.person('harbor', { storeLimit: { websites: ['base'], storeViews: [] } });
    const client = await t.connect('harbor', p.token);
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(RESOURCES.map((r) => r.uri));
    const uri = RESOURCES[0]?.uri ?? '';
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: RESOURCES[0]?.text });
  });

  it('count for the limit of the device', async () => {
    t = await testApp({
      frozen: true,
      config: { rateLimits: { ...DEFAULT_RATE_LIMITS, perDevicePerMinute: 2 } },
    });
    const p = await t.person('harbor');
    const ask = () =>
      t.post('harbor', p.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'prompts/get',
        params: { name: 'daily-check', arguments: {} },
      });
    expect([(await ask()).status, (await ask()).status, (await ask()).status]).toEqual([200, 200, 429]);
  });
});

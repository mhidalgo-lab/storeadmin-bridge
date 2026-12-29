// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CORE_TOOLS, defineTool, type ToolDefinition, ToolRegistry } from '../src/index.ts';

const tool = (over: Partial<ToolDefinition> = {}): ToolDefinition =>
  defineTool({
    name: 'get_thing',
    title: 'Get a thing',
    description: 'Reads one thing by its id. Not paged.',
    kind: 'read',
    pack: 'things',
    storeScope: 'global',
    cost: 1,
    inputSchema: z.object({ id: z.string() }),
    handler: async () => ({ text: 'ok' }),
    ...over,
  } as ToolDefinition);

describe('registry', () => {
  it('accepts every built-in tool', () => {
    const r = new ToolRegistry();
    for (const t of CORE_TOOLS) r.register(t);
    expect(r.list().map((t) => t.name)).toEqual(['whoami']);
  });

  it.each([
    ['name', { name: 'GetThing' }, /snake_case/],
    ['title', { title: '' }, /title/],
    ['description', { description: 'short' }, /description/],
    ['kind', { kind: 'write' as never }, /only read tools/],
    ['pack', { pack: 'My Pack' }, /pack id/],
    ['store scope', { storeScope: undefined as never }, /storeScope/],
    ['cost', { cost: -1 }, /cost/],
    ['secret argument', { inputSchema: z.object({ a: z.object({ api_key: z.string() }) }) }, /secret-like/],
    ['one-time code argument', { inputSchema: z.object({ otp: z.string() }) }, /secret-like/],
  ])('refuses a bad %s', (_what, over, message) => {
    expect(() => new ToolRegistry().register(tool(over as Partial<ToolDefinition>))).toThrow(message);
  });

  it('refuses a second tool with the same name, whatever pack it comes from', () => {
    const r = new ToolRegistry().register(tool());
    expect(() => r.register(tool({ pack: 'other' }))).toThrow(/twice/);
  });

  it('selects by pack, name, budget and store limit', () => {
    const r = new ToolRegistry()
      .register(tool({ name: 'a_one', pack: 'a' }))
      .register(tool({ name: 'b_one', pack: 'b', cost: 9 }))
      .register(tool({ name: 'b_two', pack: 'b', storeScope: 'hidden' }));
    const names = (o: Parameters<typeof r.select>[0]) => r.select(o).map((t) => t.name);
    expect(names({})).toEqual(['a_one', 'b_one', 'b_two']);
    expect(names({ packs: ['a'] })).toEqual(['a_one']);
    expect(names({ packs: [] })).toEqual([]);
    expect(names({ allowed: ['b_two'] })).toEqual(['b_two']);
    expect(names({ maxCost: 5 })).toEqual(['a_one', 'b_two']);
    expect(names({ storeScoped: true })).toEqual(['a_one', 'b_one']);
  });
});

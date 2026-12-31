// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BUILT_IN_PACKS,
  builtInRegistry,
  defineTool,
  type Pack,
  type ToolDefinition,
  ToolRegistry,
} from '../src/index.ts';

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
  it('accepts every built-in pack', () => {
    const r = builtInRegistry();
    expect(r.packs().map((p) => p.id)).toEqual(BUILT_IN_PACKS.map((p) => p.id));
    expect(r.list().length).toBeGreaterThan(0);
  });

  it.each<[string, Partial<Pack>, RegExp]>([
    ['the id of a built-in pack', { id: 'core' }, /registered twice/],
    ['a bad id', { id: 'My Pack' }, /kebab-case/],
    ['no title', { title: ' ' }, /title/],
    ['no tools', { tools: [] }, /no tools/],
    ['a tool of another pack', { tools: [tool({ pack: 'other' })] }, /another pack/],
    ['the name of a built-in tool', { tools: [tool({ name: 'whoami' })] }, /registered twice/],
  ])('refuses a pack with %s', (_what, over, message) => {
    const pack: Pack = { id: 'things', title: 'Things', byDefault: true, tools: [tool()], ...over };
    expect(() => builtInRegistry().registerPack(pack)).toThrow(message);
  });

  it('knows which packs are on', () => {
    const pack = (id: string, byDefault: boolean): Pack => ({
      id,
      title: id,
      byDefault,
      tools: [tool({ name: `get_${id}`, pack: id })],
    });
    const r = new ToolRegistry().registerPack(pack('a', true)).registerPack(pack('b', false));
    expect([r.packOn('a', {}), r.packOn('b', {}), r.packOn('x', {})]).toEqual([true, false, false]);
    const only = { packs: ['b'] };
    expect([r.packOn('a', only), r.packOn('b', only), r.packOn('core', { packs: [] })]).toEqual([
      false,
      true,
      true,
    ]);
  });

  it.each([
    ['name', { name: 'GetThing' }, /snake_case/],
    ['title', { title: '' }, /title/],
    ['description', { description: 'short' }, /description/],
    ['kind', { kind: 'write' as never }, /needs a write spec/],
    ['pack', { pack: 'My Pack' }, /pack id/],
    ['store scope', { storeScope: undefined as never }, /storeScope/],
    ['cost', { cost: -1 }, /cost/],
    ['secret argument', { inputSchema: z.object({ a: z.object({ api_key: z.string() }) }) }, /secret-like/],
    ['one-time code argument', { inputSchema: z.object({ otp: z.string() }) }, /secret-like/],
  ])('refuses a bad %s', (_what, over, message) => {
    expect(() => new ToolRegistry().register(tool(over as Partial<ToolDefinition>))).toThrow(message);
  });

  it('wants two write operations of a tool that chooses between them', () => {
    const real = builtInRegistry()
      .list()
      .find((t) => t.name === 'update_stock') as ToolDefinition;
    const write = { ...(real.write as NonNullable<ToolDefinition['write']>) };
    const one = real.needs?.filter((op) => !('write' in op) || op.id === 'stock.save_item');
    expect(() => new ToolRegistry().register({ ...real, needs: one as never })).toThrow(/at least two/);
    delete (write as { alternatives?: true }).alternatives;
    expect(() => new ToolRegistry().register({ ...real, write })).toThrow(/exactly one/);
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

// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { expect, it } from 'vitest';
import { main } from '../src/main.ts';

const run = async (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, {});
  return { code, out: out.join('\n'), err: err.join('\n') };
};

it('prints the version and the help with the disclaimer', async () => {
  expect(await run('version')).toEqual({ code: 0, out: VERSION, err: '' });
  expect((await run('help')).out).toContain('not affiliated with Adobe');
});

it('refuses an unknown command on stderr without repeating it', async () => {
  const r = await run('--token=abc123');
  expect(r.code).toBe(2);
  expect(r.out).toBe('');
  expect(r.err).not.toContain('abc123');
});

it('stops on a wrong setting, before serving', async () => {
  const err: string[] = [];
  const io = { out: () => undefined, err: (t: string) => err.push(t) };
  expect(await main(['stdio'], io, { SAB_ULR: 'https://store.example.com' })).toBe(2);
  expect(err.join()).toContain('Unknown setting: SAB_ULR');
});

// SPDX-License-Identifier: Apache-2.0
import { VERSION } from '@storeadmin-bridge/core';
import { expect, it } from 'vitest';
import { main } from '../src/main.ts';

const run = (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

it('prints the version and the help with the disclaimer', () => {
  expect(run('version')).toEqual({ code: 0, out: VERSION, err: '' });
  expect(run('help').out).toContain('not affiliated with Adobe');
});

it('refuses an unknown command on stderr without repeating it', () => {
  const r = run('--token=abc123');
  expect(r.code).toBe(2);
  expect(r.out).toBe('');
  expect(r.err).not.toContain('abc123');
});

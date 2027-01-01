// SPDX-License-Identifier: Apache-2.0
// The last line of defence of an approval: only a text, a number, a boolean or nothing is written into it.
import { describe, expect, it } from 'vitest';
import { paramValue } from '../src/commerce/request.ts';
import { quoteValue, renderChange } from '../src/writes/render.ts';

describe('quoteValue', () => {
  it.each([[['a\u2028b']], [{ a: 'x' }], [Number.NaN], [1n]])('refuses %o', (value) => {
    expect(() => quoteValue(value as never)).toThrow('not a text');
    expect(() => renderChange({ label: 'sku', after: value as never })).toThrow('not a text');
  });

  it('writes what a preview holds', () => {
    expect([quoteValue('a'), quoteValue(1), quoteValue(false), quoteValue(null)]).toEqual([
      '"a"',
      '1',
      'false',
      '(none)',
    ]);
  });
});

describe('a value in a path', () => {
  it.each(['a\u009bb', 'a\u0085b'])('has no C1 control: %j', (id) => {
    expect(() => paramValue('id', { type: 'string' }, { params: { id } }, { page: 1, limit: 1 })).toThrow(
      'one line',
    );
  });
});

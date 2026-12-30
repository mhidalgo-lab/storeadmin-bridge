// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { purgeAudit } from '../src/index.ts';
import { call, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

describe('tool call audit', () => {
  it('holds names, ids and numbers: no argument value in a row or a line', async () => {
    t = await testApp();
    const p = await t.person();
    await t.post(
      'harbor',
      p.token,
      call('get_order', { order_number: 'value-of-the-caller', unknown_one: 1 }),
    );
    const [row] = await t.audit();
    expect(row).toMatchObject({ action: 'get_order', argNames: ['(unknown)', 'order_number'] });
    expect(`${JSON.stringify(row)}${t.logs.join()}`).not.toContain('value-of-the-caller');
  });

  it('records an error with its code', async () => {
    t = await testApp();
    const p = await t.person();
    await t.post('harbor', p.token, call('get_order', { order_number: '999999999' }));
    expect((await t.audit())[0]).toMatchObject({ outcome: 'error', errorCode: 'SAB_NOT_FOUND' });
  });

  it('never changes a result when the row cannot be written', async () => {
    t = await testApp();
    const p = await t.person();
    Object.assign(t.storage.audit, { append: () => Promise.reject(new Error('disk full')) });
    const res = await t.post('harbor', p.token, call('whoami'));
    expect(res.status).toBe(200);
    expect(t.logs.join()).toContain('audit write failed');
  });
});

describe('purgeAudit', () => {
  it('deletes rows past retention in batches and keeps the rest', async () => {
    t = await testApp();
    const day = 86_400_000;
    const now = 200 * day;
    for (const at of [1, 2, 3, 4, 5, 150 * day])
      await t.storage.audit.append({ at, kind: 'auth', action: 'token.refused', outcome: 'refused' });
    expect(await purgeAudit(t.storage, 90, now, 2)).toBe(5);
    expect(await t.audit()).toHaveLength(1);
    await expect(purgeAudit(t.storage, 0, now)).rejects.toThrow(RangeError);
    await expect(purgeAudit(t.storage, 90, now, 0)).rejects.toThrow(RangeError);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { checkStores, isPrivateAddress, storeUrlProblems } from '../src/index.ts';
import { type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t?.close());

const strict = { allowedDomains: [], allowPrivateAddresses: false, testMode: false };

describe('storeUrlProblems', () => {
  it.each([
    'https://store.example.com',
    'https://example.com:8443/shop',
    'https://203.0.113.200.example.com',
    'https://93.184.216.34',
  ])('accepts %s', (url) => {
    expect(storeUrlProblems(url, strict)).toEqual([]);
  });

  it.each([
    'http://store.example.com',
    'https://localhost',
    'https://a.localhost',
    'https://127.0.0.1',
    'https://2130706433',
    'https://10.0.0.1',
    'https://169.254.169.254',
    'https://192.168.1.1',
    'https://[::1]',
    'https://[fd00::1]',
    'https://[::ffff:10.0.0.1]',
    'https://user:pass@store.example.com',
    'https://store.example.com/rest',
    'not a url',
  ])('refuses %s', (url) => {
    const problems = storeUrlProblems(url, strict);
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain('example.com/');
  });

  it('allows what the settings allow', () => {
    expect(storeUrlProblems('https://10.0.0.1', { ...strict, allowPrivateAddresses: true })).toEqual([]);
    expect(storeUrlProblems('http://127.0.0.1:8080', { ...strict, testMode: true })).toEqual([]);
    const limited = { ...strict, allowedDomains: ['example.com'] };
    expect(storeUrlProblems('https://a.example.com', limited)).toEqual([]);
    expect(storeUrlProblems('https://example.com', limited)).toEqual([]);
    expect(storeUrlProblems('https://badexample.com', limited)).toHaveLength(1);
    for (const ip of [
      '64:ff9b:1::a9fe:a9fe',
      '::ffff:0:127.0.0.1',
      '2001:0:1::1',
      '2001:20::1',
      '3fff::1',
      '5f00::1',
      '192.88.99.1',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['2001:4860:4860::8888', '2001:200::1', '2606:4700::1111', '64:ff9b::5db8:d822'])
      expect(isPrivateAddress(ip), ip).toBe(false);
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
    expect(isPrivateAddress('store.example.com')).toBe(false);
  });
});

describe('checkStores', () => {
  it('names every stored store that breaks the policy, never its address', async () => {
    t = await testApp({
      deps: {
        resolvesToPrivate: async (host) => {
          if (host === 'gone.example.com') throw new Error('no name');
          return host === 'inside.example.com';
        },
      },
    });
    await t.addStore('fine', 'https://store.example.com');
    await t.addStore('plain', 'https://10.1.2.3');
    await t.addStore('inside', 'https://inside.example.com');
    await t.addStore('gone', 'https://gone.example.com');
    const problems = await checkStores(t.deps);
    expect(problems.sort()).toEqual([
      'store "gone": the store host could not be resolved',
      'store "inside": the store host resolves to a private address',
      'store "plain": the store address is a private or special address',
    ]);
  });
});

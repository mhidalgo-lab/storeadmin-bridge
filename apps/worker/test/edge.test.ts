// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { edgeThrottle } from '../src/edge.ts';

const from = (address?: string) =>
  new Request('https://bridge.example.com/', {
    headers: address === undefined ? {} : { 'cf-connecting-ip': address },
  });
const binding = (success: boolean, keys: string[] = []) => ({
  EDGE_RATE_LIMIT: {
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success };
    },
  },
});

describe('the throttle before anything', () => {
  it('does nothing without the binding or without an address', async () => {
    expect(await edgeThrottle(from('203.0.113.7'), {})).toBeUndefined();
    expect(await edgeThrottle(from(), binding(false))).toBeUndefined();
  });

  it('refuses over the limit, an IPv6 client by its /64', async () => {
    const keys: string[] = [];
    expect(await edgeThrottle(from('203.0.113.7'), binding(true, keys))).toBeUndefined();
    const res = await edgeThrottle(from('2001:db8:1:2:3:4:5:6'), binding(false, keys));
    expect(res?.status).toBe(429);
    expect(res?.headers.get('retry-after')).toBe('10');
    expect(res?.headers.get('x-content-type-options')).toBe('nosniff');
    expect(keys).toEqual(['203.0.113.7', '2001:db8:1:2::/64']);
  });

  it('goes on when the binding fails', async () => {
    const env = { EDGE_RATE_LIMIT: { limit: () => Promise.reject(new Error('gone')) } };
    const log: string[] = [];
    expect(await edgeThrottle(from('203.0.113.7'), env, (m) => log.push(m))).toBeUndefined();
    expect(log).toHaveLength(1);
  });
});

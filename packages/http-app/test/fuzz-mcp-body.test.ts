// SPDX-License-Identifier: Apache-2.0
// Whatever bytes a signed-in client posts, the answer is a protocol answer or a 4xx, and what is not one JSON-RPC
// message reaches no tool and no store.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fuzz, fuzzTimeout, hostileText } from '../../core/test/fuzz.ts';
import { DEFAULT_RATE_LIMITS } from '../src/index.ts';
import { testApp } from './helpers.ts';

const method = fc.constantFrom(
  'tools/call',
  'tools/list',
  'initialize',
  'server/discover',
  'prompts/list',
  'prompts/get',
  'resources/read',
  'ping',
  'no/such',
);
const tool = fc.constantFrom('whoami', 'search_orders', 'get_order', 'no_such_tool', '__proto__');
const json = fc.jsonValue({ maxDepth: 3 });
const params = fc.oneof(
  json,
  fc.record(
    { name: fc.oneof(tool, json), arguments: json, _meta: json, protocolVersion: json, capabilities: json },
    { requiredKeys: [] },
  ),
);
const message = fc.record(
  {
    jsonrpc: fc.constantFrom('2.0', '2.0', '2.0', '1.0'),
    id: fc.oneof(fc.nat(), json),
    method: fc.oneof(method, method, json),
    params,
    result: json,
  },
  { requiredKeys: [] },
);
const orders = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_orders' } };
const body = fc.oneof(
  { arbitrary: message.map((m) => JSON.stringify(m)), weight: 6 },
  { arbitrary: json.map((v) => JSON.stringify(v)), weight: 2 },
  { arbitrary: fc.array(message, { maxLength: 3 }).map((m) => JSON.stringify(m)), weight: 1 },
  {
    arbitrary: fc
      .tuple(fc.constantFrom('', '\ufeff', ' ', '\0'), hostileText(), message)
      .map(([a, b, m]) => `${a}${b}${JSON.stringify(m)}`),
    weight: 1,
  },
  { arbitrary: fc.string({ unit: 'binary', maxLength: 200 }), weight: 1 },
  { arbitrary: fc.constant(`${'['.repeat(30_000)}${']'.repeat(30_000)}`), weight: 1 },
);
const headers = fc.record(
  {
    'content-type': fc.constantFrom('application/json', 'text/plain', 'application/json; charset=utf-16'),
    accept: fc.constantFrom('application/json, text/event-stream', '*/*', 'text/html'),
    'mcp-protocol-version': fc.constantFrom('2025-06-18', '2026-07-28', '1999-01-01'),
    'mcp-method': method,
    'mcp-name': tool,
    'mcp-session-id': fc.constantFrom('x', '../..'),
  },
  { requiredKeys: [] },
);

/** As the server reads it: a byte order mark is dropped by the decoder. */
function oneMessage(text: string): boolean {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(new TextEncoder().encode(text)));
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

describe('fuzz: the body of the MCP route', () => {
  it(
    'answers without a server error, and sends nothing for what is not one message',
    async () => {
      const most = 1_000_000;
      const t = await testApp({
        config: { rateLimits: { ...DEFAULT_RATE_LIMITS, perUserPerMinute: most, perDevicePerMinute: most } },
      });
      const p = await t.person();
      await t.post('harbor', p.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      await expect
        .poll(() => t.storage.profiles.get(p.workspace.id, p.workspace.credentialId as string, 1))
        .toBeDefined();
      await fc.assert(
        fc.asyncProperty(body, headers, async (text, extra) => {
          const before = t.requests.length;
          const res = await t.post('harbor', p.token, text, { headers: extra as Record<string, string> });
          const answer = await res.text();
          expect(res.status, answer).toBeLessThan(500);
          expect(answer).not.toMatch(/\n\s+at |SAB_INTERNAL/);
          if (!oneMessage(text)) {
            expect(res.status).toBeGreaterThanOrEqual(400);
            expect(t.requests.length).toBe(before);
          }
        }),
        { ...fuzz(120), examples: [[JSON.stringify([orders, orders]), {}]] },
      );
      expect(t.logs.join('\n')).not.toContain(p.token);
      await t.close();
    },
    fuzzTimeout,
  );
});

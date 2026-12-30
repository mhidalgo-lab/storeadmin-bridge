// SPDX-License-Identifier: Apache-2.0
// Two isolates of the Worker, each the bundled entry running as its own Worker (vitest.config.ts), on the D1 database
// this test fills. A limit that lived in the memory of an isolate would be doubled; one that lives in D1 is not.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { mcpRequest, world } from './world.ts';

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

describe('two isolates, one database', () => {
  it('keeps the concurrency cap of the credential', async () => {
    const w = await world({ SAB_CONCURRENCY: '2' });
    const tokens: string[] = [];
    for (let i = 0; i < 4; i++) tokens.push(await w.person());
    // What the store can do is looked at once and kept in D1, so the isolates have no reason to look.
    await w.call(tokens[0] as string, 'whoami');

    const isolates = [env['ISOLATE_A'] as Fetcher, env['ISOLATE_B'] as Fetcher];
    const call = async (i: number, name: string): Promise<string> =>
      (await (isolates[i % 2] as Fetcher).fetch(mcpRequest(tokens[i] as string, name))).text();
    // One after the other: each isolate starts.
    await call(0, 'whoami');
    await call(1, 'whoami');

    const inFlight = async (): Promise<number> => {
      const { results } = (await w.env.DB?.prepare(
        "SELECT COUNT(*) AS n FROM limit_leases WHERE key LIKE 'cc:%'",
      ).all()) ?? { results: [] };
      return Number(results?.[0]?.['n'] ?? 0);
    };
    let done = false;
    const calls = Promise.all(tokens.map((_, i) => call(i, 'search_orders'))).finally(() => {
      done = true;
    });
    let peak = 0;
    while (!done) {
      peak = Math.max(peak, await inFlight());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const answer of await calls) expect(answer).not.toContain('"isError":true');
    expect(peak).toBe(2);
  });
});

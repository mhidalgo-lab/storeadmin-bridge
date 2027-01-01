// SPDX-License-Identifier: Apache-2.0
// Self-monitoring on the MCP route (ADR-0029): what is observed, and that the export is waited for after the answer.
import type { TelemetrySource, ToolRecord } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { call, listTools, PUBLIC_URL, testApp } from './helpers.ts';

function source(done: () => Promise<void> | undefined = () => undefined) {
  const records: ToolRecord[] = [];
  let scopes = 0;
  const telemetry: TelemetrySource = {
    scope: () => {
      scopes++;
      return { observer: { toolCall: (r) => void records.push(r) }, done };
    },
  };
  return { telemetry, records, scopes: () => scopes };
}

describe('telemetry on the MCP route', () => {
  it('hears of each tool call with its store requests, and of nothing else', async () => {
    const s = source();
    const t = await testApp({ deps: { telemetry: s.telemetry } });
    const me = await t.person();
    await (await t.post('harbor', me.token, listTools)).text();
    await (await t.post('harbor', me.token, call('no_such_tool'))).text();
    expect(s.scopes()).toBe(0);
    await (await t.post('harbor', me.token, call('search_products', { name: 'SENTINEL' }))).text();
    expect(s.records).toHaveLength(1);
    expect(s.records[0]).toMatchObject({ tool: 'search_products', pack: 'catalog', outcome: 'ok' });
    expect(s.records[0]?.upstream.length).toBeGreaterThan(0);
    expect(JSON.stringify(s.records)).not.toMatch(/SENTINEL|harbor|example\.com|usr_|wsp_/);
  });

  it('does not observe a call that a quota refused', async () => {
    const s = source();
    const t = await testApp({ deps: { telemetry: s.telemetry } });
    const me = await t.person();
    await t.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 1 } });
    await (await t.post('harbor', me.token, call('whoami'))).text();
    const refused = await (await t.post('harbor', me.token, call('whoami'))).text();
    expect(refused).toContain('SAB_QUOTA_EXCEEDED');
    expect(s.records).toHaveLength(1);
  });

  it('answers at once and hands the export to waitUntil, even one that never ends', async () => {
    const hanging = new Promise<void>(() => undefined);
    const s = source(() => hanging);
    const t = await testApp({ deps: { telemetry: s.telemetry } });
    const me = await t.person();
    const waited: unknown[] = [];
    const res = await t.app.request(
      `${PUBLIC_URL}/w/harbor/mcp`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${me.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(call('whoami')),
      },
      {},
      { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException: () => {} } as never,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('storeadmin-bridge');
    expect(waited).toContain(hanging);
  });
});

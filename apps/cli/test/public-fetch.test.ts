// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type LookupAll, publicFetch } from '../src/serve/public-fetch.ts';

let server: Server;
let port: number;
let asked = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    asked++;
    if (req.url === '/moved') res.writeHead(302, { location: 'https://elsewhere.example/' }).end();
    else if (req.url === '/slow') res.writeHead(200).write('{');
    else res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const answers =
  (...addresses: string[]): LookupAll =>
  (_host, done) =>
    done(
      null,
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );

describe('requests to a host a stranger names', () => {
  it.each([
    ['a private address', answers('10.0.0.7')],
    ['this machine', answers('127.0.0.1')],
    ['a public and a private address', answers('203.0.113.9', '192.168.1.4')],
    ['a mapped private address', answers('::ffff:127.0.0.1')],
    ['nothing', answers()],
  ])('never connects when the name resolves to %s', async (_what, lookup) => {
    const before = asked;
    await expect(publicFetch({ lookup })(`https://app.example:${port}/`, {})).rejects.toThrow(
      /public address/,
    );
    expect(asked).toBe(before);
  });

  it.each([
    'https://127.0.0.1/',
    'https://10.1.2.3/',
    'https://[::1]/',
    'https://[::ffff:7f00:1]/',
    'https://2130706433/',
    'http://app.example/',
  ])('refuses %s', async (url) => {
    await expect(publicFetch({ lookup: answers('203.0.113.9') })(url, {})).rejects.toThrow(/public https/);
  });

  it('reads a loopback host in test mode, does not follow a redirect and stops when told', async () => {
    const get = publicFetch({ isAllowedLoopback: (h) => h === '127.0.0.1' });
    const res = await get(`http://127.0.0.1:${port}/`, {});
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'application/json']);
    expect(await res.json()).toEqual({ ok: true });
    expect((await get(`http://127.0.0.1:${port}/moved`, {})).status).toBe(302);
    const slow = await get(`http://127.0.0.1:${port}/slow`, { signal: AbortSignal.timeout(100) });
    await expect(slow.text()).rejects.toThrow();
  });
});

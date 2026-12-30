// SPDX-License-Identifier: Apache-2.0
// The invented shop of the core tests on a loopback port, with what a real store asks: a token, and for one admin user a
// one-time code. `GET /__seen` lists which token each request brought, so a test can tell whose login was used.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { shopData, shopHandler } from '../packages/core/test/harness/shop.ts';
import { ADMIN, SHARED_TOKEN } from './world.ts';

export interface FakeStoreServer {
  readonly url: string;
  close(): Promise<void>;
}

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function serveFakeStore(): Promise<FakeStoreServer> {
  const shop = shopHandler(shopData());
  const userToken = `${encode({ alg: 'none' })}.${encode({ exp: Math.floor(Date.now() / 1000) + 14_400 })}.fake`;
  const seen: Array<{ path: string; as: 'shared' | 'admin-user' }> = [];
  const server = createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const answer = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const body = sent === '' ? undefined : JSON.parse(sent);
    if (u.pathname === '/__seen') return answer(200, seen);
    const path = u.pathname.replace(/^\/rest(?:\/(?!V1)\w+)?\/V1/, '');
    const refused = { message: 'The account sign-in was incorrect or your account is disabled temporarily.' };
    const login = body as { username?: string; password?: string; otp?: string } | undefined;
    const known = login?.username === ADMIN.username && login.password === ADMIN.password;
    if (path === '/integration/admin/token')
      return known
        ? answer(400, { message: 'Use the 2fa endpoints.', parameters: { active_providers: ['google'] } })
        : answer(401, refused);
    if (path === '/tfa/provider/google/authenticate')
      return known && login.otp === ADMIN.code ? answer(200, userToken) : answer(401, refused);
    const bearer = req.headers.authorization?.replace(/^Bearer /, '');
    const as = bearer === SHARED_TOKEN ? 'shared' : bearer === userToken ? 'admin-user' : undefined;
    if (as === undefined)
      return answer(401, { message: "The consumer isn't authorized to access %resources." });
    seen.push({ path, as });
    if (path === '/modules') return answer(200, ['Magento_Store', 'MageOS_RMA']);
    const [status, reply] = shop({
      url: u.href,
      method: req.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers: new Headers(),
      body,
    }) ?? [404, { message: 'Request does not match any route.' }];
    answer(status, reply);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

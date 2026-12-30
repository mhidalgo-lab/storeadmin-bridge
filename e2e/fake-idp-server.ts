// SPDX-License-Identifier: Apache-2.0
// The fake identity provider of the unit tests behind a real loopback port.
//   GET  /authorize   approves the chosen person at once: a redirect back with a code, no form.
//   POST /__person    chooses who the next authorizations sign in: {email, name, authAgeSeconds?}.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeIdp, type FakePerson } from '../packages/auth/test/harness/fake-idp.ts';

export interface FakeIdpServer {
  readonly issuer: string;
  close(): Promise<void>;
}

export async function serveFakeIdp(): Promise<FakeIdpServer> {
  // The issuer must be known before the first request, so bind first and build the fake after.
  let idp: FakeIdp | undefined;
  let person: FakePerson = { sub: 'sub-ada', email: 'ada@example.com', name: 'Ada Example' };
  let authAge = 0;
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const url = new URL(req.url ?? '/', issuer);
      const method = req.method ?? 'GET';
      if (idp === undefined) throw new Error('not ready');
      if (url.pathname === '/__person' && method === 'POST') {
        const given = JSON.parse(body) as { email: string; name: string; authAgeSeconds?: number };
        person = { sub: `sub-${given.email}`, email: given.email, name: given.name };
        authAge = given.authAgeSeconds ?? 0;
        res.writeHead(204).end();
        return;
      }
      if (url.pathname === '/authorize') {
        const authTime = Math.floor(Date.now() / 1000) - authAge;
        const back = await idp.authorize(url.href, { ...person, authTime });
        res.writeHead(302, { location: back, 'cache-control': 'no-store' }).end();
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const answer = await idp.fetch(url.href, {
        method,
        headers,
        redirect: 'manual',
        ...(method === 'GET' ? {} : { body }),
      });
      res.writeHead(answer.status, {
        'content-type': answer.headers.get('content-type') ?? 'application/json',
      });
      res.end(await answer.text());
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain' }).end('fake idp error');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  idp = new FakeIdp({ issuer });
  return { issuer, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

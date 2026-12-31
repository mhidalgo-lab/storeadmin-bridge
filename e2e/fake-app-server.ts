// SPDX-License-Identifier: Apache-2.0
// An app that connects with OAuth, on a loopback port: the document that describes it and the page its answer goes to.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeAppServer {
  readonly url: string;
  close(): Promise<void>;
}

export async function serveFakeApp(): Promise<FakeAppServer> {
  let url = '';
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (pathname === '/app.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          client_id: `${url}/app.json`,
          client_name: 'Example Notes',
          redirect_uris: [`${url}/callback`],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      );
      return;
    }
    // Some apps send the answer on to another address: a policy that only knows the first one would stop that.
    if (pathname === '/callback') {
      const { port } = server.address() as AddressInfo;
      res.writeHead(302, {
        location: `http://localhost:${port}/done${new URL(req.url ?? '/', 'http://x').search}`,
      });
      res.end();
      return;
    }
    res.writeHead(pathname === '/done' ? 200 : 404, { 'content-type': 'text/html' });
    // The icon is named so that the browser does not ask for one.
    res.end('<!doctype html><title>app</title><link rel="icon" href="data:,"><p>Back in the app</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

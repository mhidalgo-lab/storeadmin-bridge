// SPDX-License-Identifier: Apache-2.0
// The test server with an owner and an admin who hold admin tokens, and one function to call the admin API.
import type { UserRole } from '@storeadmin-bridge/storage';
import { PUBLIC_URL, type TestApp, type TestOptions, testApp } from './helpers.ts';

export interface Admin {
  readonly userId: string;
  readonly token: string;
  readonly tokenId: string;
}

export interface Reply {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: the JSON of the API, read by the tests
  readonly body: any;
  readonly text: string;
  readonly headers: Headers;
}

export interface AdminApp extends TestApp {
  readonly owner: Admin;
  readonly admin: Admin;
  /** A new person with an admin token. */
  signedIn(role: UserRole): Promise<Admin>;
  /** One request to the admin API, as `who` (a person or a token; null: none). A text body is sent as it is. */
  api(
    who: Admin | string | null,
    method: string,
    path: string,
    body?: unknown,
    init?: RequestInit,
  ): Promise<Reply>;
  /** Everything a secret must never be in: every answer, the log and the audit rows. */
  seen(): Promise<string>;
}

export async function adminApp(options: TestOptions = {}): Promise<AdminApp> {
  const t = await testApp(options);
  const answers: string[] = [];
  const signedIn = async (role: UserRole): Promise<Admin> => {
    const userId = await t.addUser(`A ${role}`, role);
    return { userId, ...(await t.addToken(userId, undefined, 'admin')) };
  };
  const owner = await signedIn('owner');
  const admin = await signedIn('admin');
  return Object.assign(t, {
    owner,
    admin,
    signedIn,
    async api(
      who: Admin | string | null,
      method: string,
      path: string,
      body?: unknown,
      init: RequestInit = {},
    ) {
      const token = typeof who === 'string' ? who : who?.token;
      const res = await t.app.request(`${PUBLIC_URL}/admin/api/v1${path}`, {
        method,
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        ...init,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      const text = await res.text();
      answers.push(text);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: res.status, body: json, text, headers: res.headers };
    },
    async seen() {
      return [...answers, ...t.logs, JSON.stringify(await t.audit())].join('\n');
    },
  });
}

/** An extension with `tools` tools whose descriptions take much room in the tool list. */
export function bulky(id: string, tools = 20): string {
  const about = 'Lists the records of this part of the invented module, for the tests of size. '.repeat(7);
  const one = (n: number) => `  list_${n}:
    title: List number ${n}
    description: ${about.slice(0, 590)}
    operation: things
    fields: [id]
    storeScope: global
`;
  return `apiVersion: storeadmin-bridge/v1
id: ${id}
version: 1.0.0
title: Bulky tools (unofficial)
operations:
  things: { rest: GET /V1/acme/things, search: { status: [eq, in], created_at: [gteq, lteq], sku: [like] } }
tools:
${Array.from({ length: tools }, (_, n) => one(n)).join('')}`;
}

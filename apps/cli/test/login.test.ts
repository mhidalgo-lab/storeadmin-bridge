// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { login } from '../src/login.ts';
import { LoginFile } from '../src/logins.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sab-login-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const TOKEN = `aGVhZGVy.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replaceAll('=', '')}.c2ln`;
const NEEDS_CODE = [400, { message: 'x', parameters: { active_providers: ['google'] } }] as const;

async function run(
  env: Record<string, string>,
  replies: ReadonlyArray<readonly [number, unknown]>,
  answers: string[],
) {
  const err: string[] = [];
  const bodies: unknown[] = [];
  const asked: string[] = [];
  const full = {
    SAB_URL: 'https://store.example.com',
    SAB_ADMIN_USERNAME: 'jane',
    SAB_STATE_DIR: join(dir, 'state'),
    ...env,
  };
  const code = await login(undefined, {
    env: full,
    io: { out: () => undefined, err: (t) => err.push(t) },
    interactive: true,
    ask: async (q, o) => {
      asked.push(`${q}${o?.hidden ? '(hidden)' : ''}`);
      return answers.shift() ?? '';
    },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      const [status, body] = replies[bodies.length - 1] ?? [500, {}];
      return new Response(JSON.stringify(body), { status });
    },
  });
  return { code, err: err.join('\n'), bodies, asked, env: full };
}

it('asks for the code when the store wants one, and saves only the token, for this user only', async () => {
  const r = await run({}, [NEEDS_CODE, [200, TOKEN]], ['my-password', '123 456']);
  expect(r.code).toBe(0);
  expect(r.asked).toEqual(['Password: (hidden)', 'Google Authenticator code: ']);
  expect(r.bodies[1]).toEqual({ username: 'jane', password: 'my-password', otp: '123456' });
  const path = join(dir, 'state', 'logins.json');
  if (process.platform !== 'win32') {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
  }
  expect(readFileSync(path, 'utf8')).not.toMatch(/my-password|123456/);
  expect(r.err).not.toMatch(/my-password|123456|c2ln/);

  const file = new LoginFile(join(dir, 'state'));
  const connection = (env: Record<string, string>) => {
    const c = loadConfig({ ...r.env, ...env }).connections[0];
    if (c === undefined) throw new Error('no connection');
    return c;
  };
  expect((await file.read(connection({})))?.reveal()).toBe(TOKEN);
  expect(await file.read(connection({ SAB_URL: 'https://other.example.com' }))).toBeUndefined();
  expect(await file.read(connection({ SAB_ADMIN_USERNAME: 'joe' }))).toBeUndefined();
});

it('saves nothing when the server can sign in by itself', async () => {
  const r = await run({ SAB_ADMIN_PASSWORD: 'pw' }, [[200, TOKEN]], []);
  expect(r).toMatchObject({ code: 0, asked: [] });
  expect(() => statSync(join(dir, 'state'))).toThrow();
});

it.each<[string, ReadonlyArray<readonly [number, unknown]>, string[], RegExp, number]>([
  ['a wrong password', [[401, {}]], ['pw'], /refused the user name or password/, 1],
  ['a wrong code', [NEEDS_CODE, [401, {}]], ['pw', '000000'], /refused the code/, 2],
  ['something that is not a code', [NEEDS_CODE], ['pw', 'abc'], /6 digits/, 1],
  ['another provider', [[400, { parameters: { active_providers: ['duo_security'] } }]], ['pw'], /Google/, 1],
  ['two-factor that was never set up', [[400, { message: 'x' }]], ['pw'], /set it up/, 1],
])('stops at %s, without trying again', async (_what, replies, answers, message, requests) => {
  const r = await run({}, replies, answers);
  expect(r.code).toBe(1);
  expect(r.err).toMatch(message);
  expect(r.bodies).toHaveLength(requests);
});

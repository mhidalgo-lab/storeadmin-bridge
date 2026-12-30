// SPDX-License-Identifier: Apache-2.0
// The first owner and their first admin token (`admin init`). Only while there is no owner.
import { DEFAULT_ADMIN_TOKEN_TTL_MS, hashToken, newToken } from '@storeadmin-bridge/auth';
import type { Random } from '@storeadmin-bridge/core';
import type { Storage, UserRecord } from '@storeadmin-bridge/storage';
import { email, userName } from './schemas.ts';

/**
 * Returns the token text, which is not stored and cannot be shown again. The two writes are separate: should the second
 * fail, a local `admin token create` makes one for the owner. Messages never repeat the input.
 */
export async function bootstrapOwner(
  storage: Storage,
  input: { name: string; email: string },
  now: number,
  random?: Random,
): Promise<{ user: UserRecord; token: string }> {
  const name = userName.safeParse(input.name);
  if (!name.success)
    throw new Error('The owner name must be 1 to 200 characters without control characters.');
  const mail = email.safeParse(input.email);
  if (!mail.success) throw new Error('The owner email is not a valid email address.');
  if ((await storage.users.count('owner')) > 0)
    throw new Error('This server is already set up: an owner exists. An owner can make more admin tokens.');
  const row = { at: now, kind: 'admin', outcome: 'ok' } as const;
  const user = await storage.users.create({ name: name.data, email: mail.data, role: 'owner' }, now, {
    audit: { ...row, action: 'owner.bootstrap' },
  });
  const token = newToken('admin', random);
  await storage.tokens.create(
    {
      kind: 'admin',
      userId: user.id,
      name: 'bootstrap',
      hash: await hashToken(token),
      expiresAt: now + DEFAULT_ADMIN_TOKEN_TTL_MS,
    },
    now,
    { audit: { ...row, action: 'token.create', userId: user.id } },
  );
  return { user, token };
}

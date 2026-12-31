// SPDX-License-Identifier: Apache-2.0
// Whether this server once issued what was presented (ADR-0020, "Limits"). Such a thing that no longer works is no failed
// sign-in: access tokens end every hour, and hosted clients send the requests of many people from one address.
import { hashToken, oauthSecretKind, tokenKind } from '@storeadmin-bridge/auth';
import type { Storage } from '@storeadmin-bridge/storage';

export async function issuedHere(storage: Storage, presented: string): Promise<boolean> {
  const kind = oauthSecretKind(presented);
  if (kind === undefined && tokenKind(presented) === undefined) return false;
  const hash = await hashToken(presented);
  if (kind === 'code') return (await storage.oauth.getCode(hash)) !== undefined;
  if (kind === 'access' || kind === 'refresh') return (await storage.oauth.getToken(hash)) !== undefined;
  return kind === undefined && (await storage.tokens.byHash(hash)) !== undefined;
}

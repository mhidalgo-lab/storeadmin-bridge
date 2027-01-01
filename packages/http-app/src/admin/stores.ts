// SPDX-License-Identifier: Apache-2.0
// `/stores` and `/credentials`: what the server connects to. Only an owner changes them (ADR-0016). A secret arrives
// only in the body that creates or replaces it, is tried, sealed and never returned: a view shows four characters.
import { type CredentialSecrets, openCredential, sealCredential } from '@storeadmin-bridge/auth';
import {
  type Credential,
  fitsPlatform,
  normaliseStoreUrl,
  platformOf,
  Secret,
} from '@storeadmin-bridge/core';
import { type CredentialRecord, newId, type StoreRecord } from '@storeadmin-bridge/storage';
import type { z } from 'zod';
import { storeProblems } from '../boot.ts';
import { ApiError, invalid, notFound } from './errors.ts';
import { credentialView, listBody, pageRequest, type Req, type Route } from './frame.ts';
import { CredentialRefused, tryCredential } from './probe.ts';
import { CredentialCreate, CredentialQuery, PageQuery, SecretReplace, StoreCreate } from './schemas.ts';

type Given = z.output<typeof SecretReplace>;

/** The given values as what is sealed and as what a connection signs in with. */
function secretsOf(given: Given): {
  secrets: CredentialSecrets;
  /** Absent: it signs in for nobody by itself, so there is nothing to try. */
  credential?: Credential;
  username?: string;
} {
  switch (given.authKind) {
    case 'oauth': {
      const { consumerKey, consumerSecret, accessToken, accessTokenSecret } = given;
      return {
        secrets: { kind: 'oauth', consumerKey, consumerSecret, accessToken, accessTokenSecret },
        credential: {
          kind: 'oauth',
          consumerKey: new Secret(consumerKey),
          consumerSecret: new Secret(consumerSecret),
          accessToken: new Secret(accessToken),
          accessTokenSecret: new Secret(accessTokenSecret),
        },
      };
    }
    case 'bearer':
      return {
        secrets: { kind: 'bearer', token: given.token },
        credential: { kind: 'bearer', token: new Secret(given.token) },
      };
    case 'admin':
      return {
        secrets: { kind: 'admin', password: given.password },
        credential: { kind: 'admin', username: given.username, password: new Secret(given.password) },
        username: given.username,
      };
    case 'ims':
    case 'ims-app': {
      const { authKind: kind, clientId, clientSecret, orgId } = given;
      return {
        secrets: { kind, clientId, clientSecret, orgId },
        ...(kind === 'ims'
          ? { credential: { kind, clientId, orgId, clientSecret: new Secret(clientSecret) } }
          : {}),
      };
    }
  }
}

async function storeOf(q: Req, id: string): Promise<StoreRecord> {
  const store = await q.deps.storage.stores.get(id);
  if (store === undefined) throw invalid('storeId', 'no store has that id');
  return store;
}

async function credentialOf(q: Req): Promise<CredentialRecord> {
  const id = q.id('credential');
  q.note({ targetId: id });
  const record = await q.deps.storage.credentials.get(id);
  if (record === undefined) throw notFound('credential');
  return record;
}

/** Tries a new secret and seals it for exactly this record. */
async function sealNew(q: Req, id: string, store: StoreRecord, given: Given) {
  const { secrets, credential, username } = secretsOf(given);
  const platform = platformOf(store.url);
  if (!fitsPlatform(given.authKind === 'ims-app' ? 'ims' : given.authKind, platform))
    throw invalid(
      'authKind',
      platform === 'saas'
        ? 'this store is on Adobe Commerce as a Cloud Service, which only takes "ims" and "ims-app"'
        : 'an Adobe credential is only for a store on Adobe Commerce as a Cloud Service',
    );
  const validation = credential === undefined ? undefined : await tryCredential(q, store, credential);
  // The store may have taken a minute.
  await q.confirm();
  const binding = { id, storeId: store.id, storeUrl: store.url, ...(username ? { username } : {}) };
  const sealed = await sealCredential(q.deps.keyring, binding, secrets, q.deps.random);
  return {
    ...sealed,
    ...(validation === undefined ? {} : { validation }),
    ...(username ? { username } : {}),
  };
}

export function storeRoutes(route: Route): void {
  route('GET', '/stores', {}, async (q) => ({
    body: listBody(await q.deps.storage.stores.list(pageRequest(q.query(PageQuery)))),
  }));

  route('GET', '/stores/:id', {}, async (q) => {
    const store = await q.deps.storage.stores.get(q.id('store'));
    if (store === undefined) throw notFound('store');
    return { body: store };
  });

  route('POST', '/stores', { action: 'store.create', ownerOnly: true, recent: true }, async (q) => {
    const body = await q.body(StoreCreate);
    const url = normaliseStoreUrl(body.url);
    if ('problem' in url) throw invalid('url', url.problem);
    const [problem] = await storeProblems(q.deps, url.url);
    if (problem !== undefined) throw invalid('url', problem);
    await q.confirm();
    const store = await q.deps.storage.stores.create({ name: body.name, url: url.url }, q.now, {
      audit: q.audit(),
    });
    return { status: 201, body: store };
  });

  route('DELETE', '/stores/:id', { action: 'store.delete', ownerOnly: true, recent: true }, async (q) => {
    const id = q.id('store');
    await q.deps.storage.stores.delete(id, { audit: q.audit({ targetId: id }) });
    return {};
  });

  route('GET', '/credentials', {}, async (q) => {
    const f = q.query(CredentialQuery);
    const page = await q.deps.storage.credentials.list({
      ...pageRequest(f),
      ...(f.storeId === undefined ? {} : { storeId: f.storeId }),
    });
    return { body: listBody(page, credentialView) };
  });

  route('GET', '/credentials/:id', {}, async (q) => ({ body: credentialView(await credentialOf(q)) }));

  route('POST', '/credentials', { action: 'credential.create', ownerOnly: true, recent: true }, async (q) => {
    const body = await q.body(CredentialCreate);
    const store = await storeOf(q, body.storeId);
    const id = newId('crd', (n) => q.deps.random.bytes(n));
    const sealed = await sealNew(q, id, store, body);
    const created = await q.deps.storage.credentials.create(
      { id, storeId: store.id, name: body.name, ...sealed },
      q.now,
      { audit: q.audit({ targetId: id }) },
    );
    return { status: 201, body: credentialView(created) };
  });

  route(
    'PUT',
    '/credentials/:id/secret',
    { action: 'credential.replace', ownerOnly: true, recent: true },
    async (q) => {
      const current = await credentialOf(q);
      const body = await q.body(SecretReplace);
      if (body.authKind !== current.authKind)
        throw invalid('authKind', `this credential signs in as "${current.authKind}"; add another for that`);
      const store = await storeOf(q, current.storeId);
      const { authKind: _kind, ...next } = await sealNew(q, current.id, store, body);
      const updated = await q.deps.storage.credentials.replace(current.id, next, { audit: q.audit() });
      await q.services.access.forgetRefusal(current).catch(() => undefined);
      return { body: credentialView(updated) };
    },
  );

  route(
    'POST',
    '/credentials/:id/test',
    { action: 'credential.test', ownerOnly: true, recent: true },
    async (q) => {
      const current = await credentialOf(q);
      if (current.authKind === 'ims-app')
        throw invalid('credential', 'an Adobe app is tried when a person signs in with it');
      const store = await storeOf(q, current.storeId);
      let credential: Credential;
      try {
        credential = await openCredential(q.deps.keyring, current, store.url);
      } catch {
        throw new ApiError(500, 'SAB_INTERNAL', 'The stored secret could not be opened.', {
          hint: 'Check SAB_MASTER_KEY (and SAB_MASTER_KEY_PREVIOUS during a rotation), or replace the secret.',
        });
      }
      let validation: CredentialRecord['validation'];
      try {
        validation = await tryCredential(q, store, credential, `${current.id}:${current.revision}`);
        if (validation.status === 'ok') await q.services.access.forgetRefusal(current);
      } catch (e) {
        // For a stored one a refusal is the finding, not a refused request.
        if (!(e instanceof CredentialRefused)) throw e;
        validation = { checkedAt: q.deps.clock.now(), status: 'failed', errorCode: e.code };
      }
      // The store may have taken a minute.
      await q.confirm();
      // Only while the secret is still the one that was tried.
      const applied = await q.deps.storage.credentials.setValidation(
        current.id,
        current.revision,
        validation,
        {
          audit: q.audit(),
        },
      );
      if (!applied)
        throw new ApiError(409, 'SAB_CONFLICT', 'The credential changed while it was being tried.', {
          hint: 'Test it again.',
        });
      return { body: credentialView({ ...current, validation }) };
    },
  );

  route(
    'DELETE',
    '/credentials/:id',
    { action: 'credential.delete', ownerOnly: true, recent: true },
    async (q) => {
      const current = await credentialOf(q);
      await q.deps.storage.credentials.delete(current.id, { audit: q.audit() });
      await q.services.access.forgetRefusal(current).catch(() => undefined);
      return {};
    },
  );
}

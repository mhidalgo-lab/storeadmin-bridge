// SPDX-License-Identifier: Apache-2.0
// `/admin/stores` and `/admin/credentials`. A secret is read from the form, handed to the operation and never put back.
import {
  type CredentialKind,
  type CredentialRow,
  credentialCreatePage,
  credentialPage,
  credentialsPage,
  type StoreRow,
  storesPage,
} from '@storeadmin-bridge/admin-ui';
import type { CredentialRecord } from '@storeadmin-bridge/storage';
import { ADOBE_CALLBACK } from '../../admin/adobe-id.ts';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { confirmed, done, frameOf, type Listed, listed } from './common.ts';

const STORES = '/admin/stores';
const CREDENTIALS = '/admin/credentials';

type Credential = Omit<CredentialRecord, 'sealed'>;

async function stores(view: View, problem?: Problem, values?: { name?: string; url?: string }) {
  const page = await view.run<{ items: StoreRow[]; next?: string }>('GET', '/stores', {
    query: { after: view.query.get('after') ?? undefined },
  });
  return storesPage({ ...frameOf(view, problem), rows: page.items, next: page.next, values });
}

const rowOf = (c: Credential, storeName: string): CredentialRow => ({
  id: c.id,
  name: c.name,
  storeName,
  authKind: c.authKind,
  username: c.username,
  hint: c.hint,
  validation: c.validation,
  createdAt: c.createdAt,
});

const allStores = (view: View, ids?: ReadonlySet<string>): Promise<Listed<StoreRow>> =>
  listed<StoreRow>(view, '/stores', ids === undefined ? {} : { ids });

async function credentials(view: View, problem?: Problem) {
  const page = await view.run<{ items: Credential[]; next?: string }>('GET', '/credentials', {
    query: { after: view.query.get('after') ?? undefined },
  });
  const ids = new Set(page.items.map((c) => c.storeId));
  const names = new Map(ids.size === 0 ? [] : (await allStores(view, ids)).items.map((s) => [s.id, s.name]));
  return credentialsPage({
    ...frameOf(view, problem),
    rows: page.items.map((c) => rowOf(c, names.get(c.storeId) ?? c.storeId)),
    next: page.next,
  });
}

async function newCredential(view: View, problem?: Problem, form?: Form) {
  return credentialCreatePage({
    ...frameOf(view, problem),
    stores: (await allStores(view)).items,
    adobeCallback: `${view.kit.origin}${ADOBE_CALLBACK}`,
    ...(form === undefined
      ? {}
      : {
          values: {
            authKind: form.text('authKind'),
            storeId: form.text('storeId'),
            name: form.text('name'),
            username: form.text('username'),
            clientId: form.text('clientId'),
            orgId: form.text('orgId'),
          },
        }),
  });
}

async function credential(view: View, id: string, problem?: Problem) {
  const c = await view.run<Credential>('GET', '/credentials/:id', { params: { id } });
  const store = await view.run<StoreRow>('GET', '/stores/:id', { params: { id: c.storeId } });
  return credentialPage({ ...frameOf(view, problem), credential: rowOf(c, store.name) });
}

const SECRET_FIELDS: Readonly<Record<CredentialKind, readonly string[]>> = {
  oauth: ['consumerKey', 'consumerSecret', 'accessToken', 'accessTokenSecret'],
  bearer: ['token'],
  admin: ['password'],
  ims: ['clientSecret'],
  'ims-app': ['clientSecret'],
};
/** Not secret, and shown again when the form was refused. */
const PLAIN_FIELDS: Readonly<Partial<Record<CredentialKind, readonly string[]>>> = {
  admin: ['username'],
  ims: ['clientId', 'orgId'],
  'ims-app': ['clientId', 'orgId'],
};

/** The body of a secret: only the fields of its kind, exactly as typed. The schema judges them. */
function secretOf(form: Form): Record<string, unknown> {
  const authKind = form.text('authKind');
  const kind =
    authKind !== undefined && Object.hasOwn(SECRET_FIELDS, authKind)
      ? (authKind as CredentialKind)
      : undefined;
  const names = kind === undefined ? [] : SECRET_FIELDS[kind];
  const plain = kind === undefined ? [] : (PLAIN_FIELDS[kind] ?? []);
  return {
    authKind,
    ...Object.fromEntries(plain.map((name) => [name, form.text(name)])),
    ...Object.fromEntries(names.map((name) => [name, form.raw(name)])),
  };
}

export function resourceScreens(on: Screens): void {
  on.page(STORES, (view) => stores(view));

  on.form(
    STORES,
    async (form) => {
      await form.run('POST', '/stores', { body: { name: form.text('name'), url: form.text('url') } });
      return done(STORES, 'created');
    },
    {
      again: (form, problem) =>
        stores(form, problem, { name: form.text('name') ?? '', url: form.text('url') ?? '' }),
    },
  );

  on.form(
    `${STORES}/:id/delete`,
    async (form) => {
      confirmed(form);
      await form.run('DELETE', '/stores/:id', { params: { id: form.param('id') } });
      return done(STORES, 'deleted');
    },
    { again: (form, problem) => stores(form, problem) },
  );

  on.page(CREDENTIALS, (view) => credentials(view));
  // Before `:id`, which would take "new" for one.
  on.page(`${CREDENTIALS}/new`, (view) => newCredential(view));
  on.page(`${CREDENTIALS}/:id`, (view) => credential(view, view.param('id')));

  on.form(
    CREDENTIALS,
    async (form) => {
      const made = await form.run<Credential>('POST', '/credentials', {
        body: { storeId: form.text('storeId'), name: form.text('name'), ...secretOf(form) },
      });
      return done(`${CREDENTIALS}/${made.id}`, 'created');
    },
    { again: (form, problem) => newCredential(form, problem, form) },
  );

  const again = (form: Form, problem: Problem) => credential(form, form.param('id'), problem);
  const back = (form: Form) => `${CREDENTIALS}/${encodeURIComponent(form.param('id'))}`;

  on.form(
    `${CREDENTIALS}/:id/secret`,
    async (form) => {
      await form.run('PUT', '/credentials/:id/secret', {
        params: { id: form.param('id') },
        body: secretOf(form),
      });
      return done(back(form), 'saved');
    },
    { again },
  );

  on.form(
    `${CREDENTIALS}/:id/test`,
    async (form) => {
      await form.run('POST', '/credentials/:id/test', { params: { id: form.param('id') } });
      return done(back(form), 'tested');
    },
    { again },
  );

  on.form(
    `${CREDENTIALS}/:id/delete`,
    async (form) => {
      confirmed(form);
      await form.run('DELETE', '/credentials/:id', { params: { id: form.param('id') } });
      return done(CREDENTIALS, 'deleted');
    },
    { again },
  );
}

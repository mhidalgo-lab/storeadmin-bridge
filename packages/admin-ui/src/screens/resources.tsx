// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// Stores and credentials: what the server connects to. Only an owner changes them. A secret is typed, sent and never
// put back in a page.
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  Button,
  DangerForm,
  DataTable,
  EmptyState,
  Facts,
  Form,
  Layout,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';

const STORES = '/admin/stores';
const CREDENTIALS = '/admin/credentials';
const enc = encodeURIComponent;

export interface StoreRow {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly createdAt: number;
}

export interface StoresProps extends PageFrame {
  readonly rows: readonly StoreRow[];
  readonly next?: string | undefined;
  readonly values?: { readonly name?: string; readonly url?: string } | undefined;
}

export function storesPage(props: StoresProps): string {
  const owner = props.user.role === 'owner';
  const csrf = props.user.csrf;
  return renderPage(
    <Layout title="Stores" user={props.user} current={STORES} flash={props.flash} problem={props.problem}>
      <PageHeader title="Stores" lead="The addresses this server may call." />
      <DataTable
        caption="Stores"
        rows={props.rows}
        next={nextHref(STORES, {}, props.next)}
        empty={owner ? 'No store yet. Add one below.' : 'No store yet. An owner can add one.'}
        columns={[
          { header: 'Name', cell: (s: StoreRow) => s.name },
          { header: 'Address', cell: (s) => <code>{s.url}</code> },
          { header: 'Added', cell: (s) => <Time at={s.createdAt} /> },
          {
            header: 'Action',
            cell: (s) =>
              owner ? (
                <DangerForm
                  action={`${STORES}/${enc(s.id)}/delete`}
                  csrf={csrf}
                  id={`delete-${s.id}`}
                  warning="Delete this store. Refused while a credential or workspace uses it."
                  submit="Delete"
                />
              ) : null,
          },
        ]}
      />
      {owner ? (
        <section aria-labelledby="add-store">
          <h2 id="add-store">Add a store</h2>
          <Form action={STORES} csrf={csrf} label="Add a store">
            <TextField
              name="name"
              label="Name"
              hint="A short label: lower-case letters, digits, - or _."
              required
              maxlength={32}
              value={props.values?.name}
              spellcheck={false}
            />
            <TextField
              name="url"
              label="Address"
              type="url"
              hint="The address of the storefront, for example https://store.example.com"
              required
              maxlength={500}
              value={props.values?.url}
            />
            <Button>Add store</Button>
          </Form>
        </section>
      ) : null}
    </Layout>,
  );
}

export type CredentialKind = 'oauth' | 'bearer' | 'admin';

const KIND_TEXT: Readonly<Record<CredentialKind, string>> = {
  oauth: 'Integration',
  bearer: 'Bearer token',
  admin: 'Admin user',
};

export interface CredentialRow {
  readonly id: string;
  readonly name: string;
  readonly storeName: string;
  readonly authKind: CredentialKind;
  /** `admin` only; not a secret. */
  readonly username?: string | undefined;
  readonly hint: string;
  readonly validation?:
    | {
        readonly checkedAt: number;
        readonly status: 'ok' | 'failed' | 'unknown';
        readonly errorCode?: string | undefined;
      }
    | undefined;
  readonly createdAt: number;
}

function Validation(props: { readonly of: CredentialRow['validation'] }): JSX.Element {
  const v = props.of;
  if (v === undefined) return <Badge tone="muted">not tested</Badge>;
  return (
    <>
      <Badge tone={v.status === 'ok' ? 'ok' : v.status === 'failed' ? 'error' : 'muted'}>
        {v.status === 'ok' ? 'accepted' : v.status === 'failed' ? 'refused' : 'could not tell'}
      </Badge>{' '}
      {v.errorCode === undefined ? null : <code>{v.errorCode}</code>} <Time at={v.checkedAt} />
    </>
  );
}

export interface CredentialsProps extends PageFrame {
  readonly rows: readonly CredentialRow[];
  readonly next?: string | undefined;
}

export function credentialsPage(props: CredentialsProps): string {
  const owner = props.user.role === 'owner';
  return renderPage(
    <Layout
      title="Credentials"
      user={props.user}
      current={CREDENTIALS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Credentials"
        lead="The shared sign-ins to stores. Secrets are kept encrypted and never shown."
        actions={owner ? <LinkButton href={`${CREDENTIALS}/new`}>Add a credential</LinkButton> : null}
      />
      <DataTable
        caption="Credentials"
        rows={props.rows}
        next={nextHref(CREDENTIALS, {}, props.next)}
        empty={
          <>
            No credential yet.{' '}
            {owner ? 'Add a store first, then a credential for it.' : 'An owner can add one.'}
          </>
        }
        columns={[
          {
            header: 'Name',
            cell: (c: CredentialRow) => <a href={`${CREDENTIALS}/${enc(c.id)}`}>{c.name}</a>,
          },
          { header: 'Store', cell: (c) => c.storeName },
          { header: 'Kind', cell: (c) => KIND_TEXT[c.authKind] },
          { header: 'Last test', cell: (c) => <Validation of={c.validation} /> },
        ]}
      />
    </Layout>,
  );
}

const SECRET = { type: 'password', required: true, maxlength: 4096 } as const;

/** The secret inputs of one kind. `prefix` keeps the ids of the three forms apart. */
function SecretInputs(props: {
  readonly kind: CredentialKind;
  readonly prefix: string;
  readonly username?: string | undefined;
}): JSX.Element {
  const field = (name: string, label: string) => (
    <TextField name={name} id={`${props.prefix}-${name}`} label={label} {...SECRET} />
  );
  return (
    <>
      <input type="hidden" name="authKind" value={props.kind} />
      {props.kind === 'oauth' ? (
        <>
          {field('consumerKey', 'Consumer key')}
          {field('consumerSecret', 'Consumer secret')}
          {field('accessToken', 'Access token')}
          {field('accessTokenSecret', 'Access token secret')}
        </>
      ) : props.kind === 'bearer' ? (
        field('token', 'Token')
      ) : (
        <>
          <TextField
            name="username"
            id={`${props.prefix}-username`}
            label="User name"
            required
            maxlength={200}
            value={props.username}
            autocomplete="off"
            spellcheck={false}
          />
          {field('password', 'Password')}
        </>
      )}
    </>
  );
}

export interface CredentialCreateProps extends PageFrame {
  readonly stores: readonly { readonly id: string; readonly name: string }[];
  /** What was typed into the form that was refused; never a secret. */
  readonly values?:
    | {
        readonly authKind?: string | undefined;
        readonly storeId?: string | undefined;
        readonly name?: string | undefined;
        readonly username?: string | undefined;
      }
    | undefined;
}

export function credentialCreatePage(props: CredentialCreateProps): string {
  return renderPage(
    <Layout
      title="Add a credential"
      user={props.user}
      current={CREDENTIALS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Add a credential"
        lead="It is tried against the store before it is saved. Choose one of the three kinds."
      />
      {props.stores.length === 0 ? (
        <EmptyState>
          Add a <a href={STORES}>store</a> first.
        </EmptyState>
      ) : (
        (['oauth', 'bearer', 'admin'] as const).map((kind) => {
          const typed = props.values?.authKind === kind ? props.values : undefined;
          return (
            <section aria-labelledby={`kind-${kind}`}>
              <h2 id={`kind-${kind}`}>{KIND_TEXT[kind]}</h2>
              {kind === 'admin' ? (
                <p class="hint">Only for a user the store asks no one-time code of.</p>
              ) : null}
              <Form action={CREDENTIALS} csrf={props.user.csrf} label={`Add: ${KIND_TEXT[kind]}`}>
                <SelectField
                  name="storeId"
                  id={`${kind}-storeId`}
                  label="Store"
                  required
                  value={typed?.storeId}
                  options={props.stores.map((s) => ({ value: s.id, label: s.name }))}
                />
                <TextField
                  name="name"
                  id={`${kind}-name`}
                  label="Name"
                  hint="A short label: lower-case letters, digits, - or _."
                  required
                  maxlength={32}
                  value={typed?.name}
                  spellcheck={false}
                />
                <SecretInputs kind={kind} prefix={kind} username={typed?.username} />
                <Button>Test and save</Button>
              </Form>
            </section>
          );
        })
      )}
    </Layout>,
  );
}

export interface CredentialDetailProps extends PageFrame {
  readonly credential: CredentialRow;
}

export function credentialPage(props: CredentialDetailProps): string {
  const c = props.credential;
  const base = `${CREDENTIALS}/${enc(c.id)}`;
  const csrf = props.user.csrf;
  return renderPage(
    <Layout
      title={c.name}
      user={props.user}
      current={CREDENTIALS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={c.name}
        actions={
          <LinkButton href={CREDENTIALS} variant="secondary">
            All credentials
          </LinkButton>
        }
      />
      <Facts
        items={[
          ['Store', c.storeName],
          ['Kind', KIND_TEXT[c.authKind]],
          ...(c.username === undefined ? [] : [['User name', c.username] as const]),
          ['Ends in', <code>{c.hint}</code>],
          ['Last test', <Validation of={c.validation} />],
          ['Added', <Time at={c.createdAt} />],
        ]}
      />
      {props.user.role === 'owner' ? (
        <>
          <h2>Test</h2>
          <Form action={`${base}/test`} csrf={csrf} label="Test">
            <Button variant="secondary">Test against the store</Button>
          </Form>
          <h2>Replace the secret</h2>
          <Form action={`${base}/secret`} csrf={csrf} label="Replace the secret">
            <SecretInputs kind={c.authKind} prefix="replace" />
            <Button>Test and replace</Button>
          </Form>
          <h2>Delete</h2>
          <DangerForm
            action={`${base}/delete`}
            csrf={csrf}
            id="delete"
            warning="Delete this credential. Refused while a workspace uses it."
            submit="Delete"
          />
        </>
      ) : null}
    </Layout>,
  );
}

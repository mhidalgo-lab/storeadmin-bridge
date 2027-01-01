// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// People and tokens. A token's hash is never passed in; the only secret is the new token of `tokenCreatedPage`.
import type { Child } from 'hono/jsx';
import {
  Badge,
  Button,
  type Column,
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
  type PanelRole,
  QueryForm,
  SecretOnce,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';

const USERS = '/admin/users';
const TOKENS = '/admin/tokens';
const enc = encodeURIComponent;

const RoleBadge = (props: { readonly role: PanelRole }) => (
  <Badge tone={props.role === 'member' ? 'muted' : 'info'}>{props.role}</Badge>
);
const EnabledBadge = (props: { readonly disabled: boolean }) =>
  props.disabled ? <Badge tone="error">disabled</Badge> : <Badge tone="ok">enabled</Badge>;

export interface UserRow {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly role: PanelRole;
  readonly createdAt: number;
  readonly disabled: boolean;
}

export interface UsersProps extends PageFrame {
  readonly rows: readonly UserRow[];
  readonly next?: string | undefined;
}

export function usersPage(props: UsersProps): string {
  return renderPage(
    <Layout title="People" user={props.user} current={USERS} flash={props.flash} problem={props.problem}>
      <PageHeader
        title="People"
        lead="Who can sign in or hold tokens. A new person is matched at sign-in by the verified email."
        actions={<LinkButton href={`${USERS}/new`}>Add a person</LinkButton>}
      />
      <DataTable
        caption="People"
        rows={props.rows}
        empty="There are no people yet. Add one, then give them access on a workspace."
        next={nextHref(USERS, {}, props.next)}
        columns={[
          { header: 'Name', cell: (u: UserRow) => <a href={`${USERS}/${enc(u.id)}`}>{u.name}</a> },
          { header: 'Email', cell: (u) => u.email },
          { header: 'Role', cell: (u) => <RoleBadge role={u.role} /> },
          { header: 'Status', cell: (u) => <EnabledBadge disabled={u.disabled} /> },
          { header: 'Created', cell: (u) => <Time at={u.createdAt} /> },
        ]}
      />
      {props.user.role === 'owner' ? (
        <section aria-labelledby="end-all-h">
          <h2 id="end-all-h">Every session</h2>
          <p>
            Signs everyone out of the panel, you included. Use it after an incident. Device and admin tokens
            are not sessions and keep working: revoke them under <a href={TOKENS}>Tokens</a>.
          </p>
          <DangerForm
            action="/admin/sessions/end-all"
            csrf={props.user.csrf}
            id="end-all-sessions"
            warning="End every session on this server. Everyone, you included, must sign in again."
            submit="End every session"
          />
        </section>
      ) : null}
    </Layout>,
  );
}

export interface UserCreateProps extends PageFrame {
  readonly values?: { readonly name?: string; readonly email?: string; readonly role?: string } | undefined;
}

export function userCreatePage(props: UserCreateProps): string {
  const roles = props.user.role === 'owner' ? ['member', 'admin', 'owner'] : ['member'];
  return renderPage(
    <Layout
      title="Add a person"
      user={props.user}
      current={USERS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Add a person"
        lead="They are not emailed. When they sign in with a provider whose verified email matches, they are this record."
      />
      <Form action={USERS} csrf={props.user.csrf} label="Add a person">
        <TextField name="name" label="Name" required maxlength={200} value={props.values?.name} />
        <TextField
          name="email"
          label="Email"
          type="email"
          required
          maxlength={254}
          autocomplete="off"
          value={props.values?.email}
        />
        <SelectField
          name="role"
          label="Role"
          value={props.values?.role ?? 'member'}
          options={roles.map((r) => ({ value: r, label: r }))}
          hint="Owners and admins manage the server; members only use workspaces. Only an owner makes an admin or an owner."
        />
        <Button>Add person</Button>
      </Form>
    </Layout>,
  );
}

export interface TokenRow {
  readonly id: string;
  readonly kind: 'device' | 'admin';
  readonly name: string;
  readonly userId: string;
  readonly userName: string;
  readonly workspaceId?: string | undefined;
  readonly workspaceName?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt?: number | undefined;
  readonly lastUsedAt?: number | undefined;
  readonly status: 'live' | 'expired' | 'revoked';
  /** Made by approving an app (ADR-0020), not by a person copying a token. */
  readonly app?: boolean | undefined;
}

function tokenColumns(csrf: string): Column<TokenRow>[] {
  return [
    { header: 'Name', cell: (t) => t.name },
    {
      header: 'Kind',
      cell: (t) =>
        t.app === true ? (
          <>
            {t.kind} <Badge tone="info">approved app</Badge>
          </>
        ) : (
          t.kind
        ),
    },
    { header: 'Person', cell: (t) => <a href={`${USERS}/${enc(t.userId)}`}>{t.userName}</a> },
    {
      header: 'Workspace',
      cell: (t) =>
        t.workspaceId === undefined ? (
          '-'
        ) : (
          <a href={`/admin/workspaces/${enc(t.workspaceId)}`}>{t.workspaceName ?? t.workspaceId}</a>
        ),
    },
    {
      header: 'Status',
      cell: (t) => <Badge tone={t.status === 'live' ? 'ok' : 'muted'}>{t.status}</Badge>,
    },
    { header: 'Created', cell: (t) => <Time at={t.createdAt} /> },
    { header: 'Expires', cell: (t) => (t.expiresAt === undefined ? 'never' : <Time at={t.expiresAt} />) },
    {
      header: 'Last used',
      cell: (t) => (t.lastUsedAt === undefined ? 'never' : <Time at={t.lastUsedAt} />),
    },
    {
      header: 'Action',
      cell: (t) =>
        t.status === 'revoked' ? null : (
          <DangerForm
            action={`${TOKENS}/${enc(t.id)}/revoke`}
            csrf={csrf}
            id={`revoke-${t.id}`}
            warning="Revoke this token. Anything using it stops working at once."
            submit="Revoke"
          />
        ),
    },
  ];
}

export interface UserDetailProps extends PageFrame {
  readonly person: UserRow;
  readonly self: boolean;
  /** Absent: not signed in yet. The provider's subject is not passed in. */
  readonly identity?:
    | {
        readonly provider: string;
        readonly email: string;
        readonly createdAt: number;
        readonly lastSignInAt?: number | undefined;
      }
    | undefined;
  readonly grants: readonly {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly customerData: boolean;
    readonly writes?: boolean | undefined;
  }[];
  /** Workspaces where this person has no grant. */
  readonly otherWorkspaces: readonly { readonly id: string; readonly name: string }[];
  readonly tokens: readonly TokenRow[];
  readonly moreTokens: boolean;
  /** Their own store logins in personal workspaces: that there is one, never what. */
  readonly logins: readonly {
    readonly id: string;
    readonly workspaceName: string;
    readonly createdAt: number;
  }[];
}

export function userDetailPage(props: UserDetailProps): string {
  const p = props.person;
  const base = `${USERS}/${enc(p.id)}`;
  const csrf = props.user.csrf;
  const owner = props.user.role === 'owner';
  // An admin acts on members only (ADR-0016); the route checks again.
  const manage = owner || p.role === 'member';
  const identity = props.identity;
  return renderPage(
    <Layout title={p.name} user={props.user} current={USERS} flash={props.flash} problem={props.problem}>
      <PageHeader
        title={p.name}
        lead={props.self ? 'This is you.' : undefined}
        actions={
          <LinkButton href={USERS} variant="secondary">
            All people
          </LinkButton>
        }
      />
      <Facts
        items={[
          ['Email', p.email],
          ['Role', <RoleBadge role={p.role} />],
          ['Status', <EnabledBadge disabled={p.disabled} />],
          ['Created', <Time at={p.createdAt} />],
        ]}
      />

      <h2>Identity</h2>
      {identity === undefined ? (
        <EmptyState>Not signed in yet. The first sign-in with a matching verified email binds it.</EmptyState>
      ) : (
        <>
          <Facts
            items={[
              ['Provider', identity.provider],
              ['Address', identity.email],
              ['Bound', <Time at={identity.createdAt} />],
              [
                'Last sign-in',
                identity.lastSignInAt === undefined ? '-' : <Time at={identity.lastSignInAt} />,
              ],
            ]}
          />
          {manage ? (
            <DangerForm
              action={`${base}/unbind`}
              csrf={csrf}
              id="unbind"
              warning="Remove the sign-in identity and end the sessions. Their next sign-in binds again by email."
              submit="Unbind identity"
            />
          ) : null}
        </>
      )}

      <h2>Access</h2>
      {props.grants.length === 0 ? (
        <EmptyState>No workspace yet. Give access to one below.</EmptyState>
      ) : (
        <ul class="items">
          {props.grants.map((g) => (
            <li>
              <a href={`/admin/workspaces/${enc(g.workspaceId)}/grants/${enc(p.id)}`}>{g.workspaceName}</a>
              {g.customerData ? <Badge tone="info">customer data</Badge> : null}
              {g.writes === true ? <Badge tone="info">may propose changes</Badge> : null}
            </li>
          ))}
        </ul>
      )}
      {props.otherWorkspaces.length === 0 ? null : (
        <>
          <h3>Give access</h3>
          <ul class="items">
            {props.otherWorkspaces.map((w) => (
              <li>
                <a href={`/admin/workspaces/${enc(w.id)}/grants/${enc(p.id)}`}>{w.name}</a>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>Tokens</h2>
      <DataTable caption="Their tokens" rows={props.tokens} columns={tokenColumns(csrf)} empty="No tokens." />
      <p>
        {props.moreTokens ? (
          <a href={`${TOKENS}?${new URLSearchParams({ userId: p.id }).toString()}`}>All their tokens</a>
        ) : (
          <a href={`${TOKENS}/new?${new URLSearchParams({ userId: p.id }).toString()}`}>Create a token</a>
        )}
      </p>

      <h2>{`Personal store logins (${props.logins.length})`}</h2>
      {props.logins.length === 0 ? (
        <EmptyState>None.</EmptyState>
      ) : (
        <ul class="items">
          {props.logins.map((l) => (
            <li>
              {l.workspaceName}, added <Time at={l.createdAt} />
              {manage || props.self ? (
                <DangerForm
                  action={`/admin/personal-credentials/${enc(l.id)}/delete`}
                  csrf={csrf}
                  id={`login-${l.id}`}
                  warning="Delete this store login. The person must sign in to the store again."
                  submit="Delete login"
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {owner && !props.self ? (
        <>
          <h2>Role</h2>
          <Form action={base} csrf={csrf} label="Change role">
            <SelectField
              name="role"
              label="Role"
              value={p.role}
              options={['member', 'admin', 'owner'].map((r) => ({ value: r, label: r }))}
              hint="Changing a role ends the person's sessions."
            />
            <Button>Change role</Button>
          </Form>
        </>
      ) : null}

      {manage && !props.self ? (
        <>
          <h2>Disable or erase</h2>
          {p.disabled ? (
            <Form action={base} csrf={csrf} label="Enable">
              <input type="hidden" name="disabled" value="false" />
              <Button variant="secondary">Enable this person</Button>
            </Form>
          ) : (
            <DangerForm
              action={base}
              csrf={csrf}
              id="disable"
              warning="Disable this person. Their sessions end, and their tokens and connected apps are revoked for good."
              submit="Disable"
            >
              <input type="hidden" name="disabled" value="true" />
            </DangerForm>
          )}
          {owner ? (
            <DangerForm
              action={`${base}/erase`}
              csrf={csrf}
              id="erase"
              warning="Erase this person for good: name and email are replaced; tokens, grants, sessions, store logins and sign-in are removed. This cannot be undone."
              submit="Erase"
            />
          ) : null}
        </>
      ) : null}
    </Layout>,
  );
}

export interface TokensProps extends PageFrame {
  readonly rows: readonly TokenRow[];
  /** As in the query: `userId`, `workspaceId`, `kind`. */
  readonly filters: {
    readonly userId?: string | undefined;
    readonly workspaceId?: string | undefined;
    readonly kind?: 'device' | 'admin' | undefined;
  };
  readonly people: readonly { readonly id: string; readonly name: string }[];
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  readonly next?: string | undefined;
}

const anyOr = (rows: readonly { readonly id: string; readonly name: string }[], any: string) => [
  { value: '', label: any },
  ...rows.map((r) => ({ value: r.id, label: r.name })),
];

export function tokensPage(props: TokensProps): string {
  const f = props.filters;
  const filtered = f.userId !== undefined || f.workspaceId !== undefined || f.kind !== undefined;
  return renderPage(
    <Layout title="Tokens" user={props.user} current={TOKENS} flash={props.flash} problem={props.problem}>
      <PageHeader
        title="Tokens"
        lead="Device tokens open one workspace; admin tokens use the admin API. A token is shown only when it is made."
        actions={<LinkButton href={`${TOKENS}/new`}>Create a token</LinkButton>}
      />
      <QueryForm action={TOKENS} label="Filter tokens">
        <SelectField
          name="kind"
          label="Kind"
          value={f.kind ?? ''}
          options={[
            { value: '', label: 'Any kind' },
            { value: 'device', label: 'Device' },
            { value: 'admin', label: 'Admin' },
          ]}
        />
        <SelectField
          name="userId"
          label="Person"
          value={f.userId ?? ''}
          options={anyOr(props.people, 'Anyone')}
        />
        <SelectField
          name="workspaceId"
          label="Workspace"
          value={f.workspaceId ?? ''}
          options={anyOr(props.workspaces, 'Any workspace')}
        />
        <Button variant="secondary">Filter</Button>
      </QueryForm>
      <DataTable
        caption="Tokens"
        columns={tokenColumns(props.user.csrf)}
        rows={props.rows}
        empty={
          filtered
            ? 'No token matches this filter.'
            : 'No tokens yet. Give a person access on a workspace, then they make one under My workspaces.'
        }
        next={nextHref(TOKENS, { kind: f.kind, userId: f.userId, workspaceId: f.workspaceId }, props.next)}
      />
    </Layout>,
  );
}

export interface TokenCreateProps extends PageFrame {
  readonly people: readonly { readonly id: string; readonly name: string; readonly email: string }[];
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  readonly values?:
    | {
        readonly kind?: 'device' | 'admin';
        readonly userId?: string;
        readonly workspaceId?: string;
        readonly name?: string;
        readonly expiresInDays?: string;
      }
    | undefined;
}

export function tokenCreatePage(props: TokenCreateProps): string {
  const v = props.values;
  return renderPage(
    <Layout
      title="Create a token"
      user={props.user}
      current={TOKENS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Create a token"
        lead="A device token needs a person with a grant on the workspace. On a personal workspace only the person themself can make one. The token is shown once, on the next page."
      />
      {props.people.length === 0 ? <EmptyState>There is nobody yet. Add a person first.</EmptyState> : null}
      <Form action={TOKENS} csrf={props.user.csrf} label="Create a token">
        <SelectField
          name="kind"
          label="Kind"
          value={v?.kind ?? 'device'}
          options={[
            { value: 'device', label: 'Device: one person, one workspace' },
            { value: 'admin', label: 'Admin: the admin API (owners and admins only)' },
          ]}
        />
        <SelectField
          name="userId"
          label="Person"
          required
          value={v?.userId ?? ''}
          options={[
            { value: '', label: 'Choose a person' },
            ...props.people.map((p) => ({ value: p.id, label: `${p.name} (${p.email})` })),
          ]}
        />
        <SelectField
          name="workspaceId"
          label="Workspace"
          hint="Needed for a device token; choose none for an admin token."
          value={v?.workspaceId ?? ''}
          options={anyOr(props.workspaces, 'None')}
        />
        <TextField
          name="name"
          label="Label"
          hint="For example laptop."
          required
          maxlength={100}
          value={v?.name}
        />
        <TextField
          name="expiresInDays"
          label="Valid for (days)"
          type="number"
          min={1}
          max={365}
          inputmode="numeric"
          hint="Empty: the default of the kind."
          value={v?.expiresInDays}
        />
        <Button>Create token</Button>
      </Form>
    </Layout>,
  );
}

export interface TokenCreatedProps extends PageFrame {
  readonly token: string;
  readonly name: string;
}

/** The answer of the POST that made the token; never a redirect, never a link. */
export function tokenCreatedPage(props: TokenCreatedProps): string {
  const back: Child = (
    <LinkButton href={TOKENS} variant="secondary">
      Back to tokens
    </LinkButton>
  );
  return renderPage(
    <Layout
      title="Token created"
      user={props.user}
      current={TOKENS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader title="Token created" lead="Give it to the person now. It cannot be shown again." />
      <SecretOnce id="new-token" label={props.name} value={props.token} />
      {back}
    </Layout>,
  );
}

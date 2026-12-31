// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/account`: what every signed-in person has. Own workspaces and how to connect, own store login, devices, sessions.
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  type BadgeTone,
  Button,
  DangerForm,
  DataTable,
  Facts,
  Form,
  Layout,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  SecretOnce,
  TextField,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';
import { type ClientSnippet, oauthSnippets, serverName } from '../snippets.ts';
import { type AppIdentity, appLabel } from './oauth.tsx';

export type WorkspaceMode = 'shared' | 'personal';
export type LoginState = 'none' | 'valid' | 'ended';

const LOGIN_BADGE: Readonly<Record<LoginState, readonly [BadgeTone, string]>> = {
  none: ['error', 'not added'],
  valid: ['ok', 'signed in'],
  ended: ['error', 'ended'],
};

const enc = encodeURIComponent;
const workspacePath = (slug: string) => `/account/workspaces/${enc(slug)}`;

function LoginBadge(props: { readonly state: LoginState }): JSX.Element {
  const [tone, text] = LOGIN_BADGE[props.state];
  return <Badge tone={tone}>{text}</Badge>;
}

export interface AccountWorkspaceItem {
  readonly slug: string;
  readonly name: string;
  readonly mode: WorkspaceMode;
  /** Personal workspaces only. */
  readonly login?: LoginState | undefined;
}

export interface AccountWorkspacesProps extends PageFrame {
  readonly items: readonly AccountWorkspaceItem[];
  readonly next?: string | undefined;
}

export function accountWorkspacesPage(props: AccountWorkspacesProps): string {
  return renderPage(
    <Layout
      title="My workspaces"
      user={props.user}
      current="/account"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="My workspaces"
        lead="Pick one to get its address and the settings for your AI client."
      />
      <DataTable
        caption="Your workspaces"
        rows={props.items}
        next={nextHref('/account', {}, props.next)}
        empty="You have no workspace yet. Ask an admin of this server to give you access."
        columns={[
          {
            header: 'Workspace',
            cell: (w: AccountWorkspaceItem) => <a href={workspacePath(w.slug)}>{w.name}</a>,
          },
          { header: 'Signs in to the store', cell: (w) => (w.mode === 'personal' ? 'as you' : 'shared') },
          {
            header: 'Store login',
            cell: (w) =>
              w.mode === 'personal' ? (
                <a href={`${workspacePath(w.slug)}/login`}>
                  <LoginBadge state={w.login ?? 'none'} />
                </a>
              ) : (
                <Badge tone="ok">ready</Badge>
              ),
          },
        ]}
      />
    </Layout>,
  );
}

export interface ConnectProps extends PageFrame {
  readonly workspace: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly mode: WorkspaceMode;
    /** Personal workspaces only. */
    readonly login?: LoginState | undefined;
  };
  /** `https://<host>/w/<slug>/mcp`. */
  readonly mcpUrl: string;
  /** `clientSnippets()` with the new token, or with `TOKEN_PLACEHOLDER`. */
  readonly snippets: readonly ClientSnippet[];
  /** Apps can connect by signing in (ADR-0020): the page shows that way first. */
  readonly oauth: boolean;
  /** Only in the answer to the POST that made the token. */
  readonly created?:
    | { readonly token: string; readonly name: string; readonly expiresAt?: number | undefined }
    | undefined;
  /** What was typed, when the token was refused. */
  readonly values?: { readonly name?: string; readonly expiresInDays?: string } | undefined;
}

/** The way without a token: the app opens this server, the person signs in and approves. */
function SignInFromApp(props: { readonly name: string; readonly url: string }): JSX.Element {
  return (
    <section aria-labelledby="by-sign-in">
      <h2 id="by-sign-in">The easy way: sign in from your app</h2>
      <p>
        Give your app the address. It opens this server in your browser, where you sign in and approve it.
        There is no token to copy.
      </p>
      {oauthSnippets(props).map((s) => (
        <Snippet id={`easy-${s.id}`} snippet={s} />
      ))}
      <p class="hint">
        If an app says it cannot sign in, use a device token below, or ask an owner of this server about
        self-registration.
      </p>
    </section>
  );
}

function Snippet(props: {
  readonly id: string;
  readonly snippet: { readonly label: string; readonly where: string; readonly code: string };
}): JSX.Element {
  const { id, snippet: s } = props;
  return (
    <section class="snippet" aria-labelledby={`${id}-h`}>
      <h3 id={`${id}-h`}>{s.label}</h3>
      <p>{s.where}</p>
      <pre>
        <code id={id}>{s.code}</code>
      </pre>
      <p class="copy-row">
        <button type="button" class="button button-secondary" data-copy={id} hidden>
          {`Copy ${s.label} settings`}
        </button>
      </p>
    </section>
  );
}

export function connectPage(props: ConnectProps): string {
  const { workspace: w, created } = props;
  return renderPage(
    <Layout
      title={`Connect: ${w.name}`}
      user={props.user}
      current="/account"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={`Connect to ${w.name}`}
        actions={
          <LinkButton href="/account" variant="secondary">
            All my workspaces
          </LinkButton>
        }
      />
      <Facts items={[['Address', <code>{props.mcpUrl}</code>]]} />
      {w.mode === 'personal' ? (
        <p>
          This workspace signs in to the store as you: <LoginBadge state={w.login ?? 'none'} />{' '}
          <a href={`${workspacePath(w.slug)}/login`}>My store login</a>
          {w.login === 'valid' ? null : '. Tools will not answer until you sign in.'}
        </p>
      ) : null}
      {/* Not on the answer that shows a new token: that one must be at the top. */}
      {props.oauth && created === undefined ? (
        <SignInFromApp name={serverName(w.slug)} url={props.mcpUrl} />
      ) : null}
      {created === undefined ? (
        <section aria-labelledby="new-token">
          <h2 id="new-token">Create a device token</h2>
          <p>
            A device token lets one client use this workspace as you. It works until it expires or you revoke
            it under <a href="/account/devices">My devices</a>.
          </p>
          <Form
            action={`${workspacePath(w.slug)}/tokens`}
            csrf={props.user.csrf}
            label="Create a device token"
          >
            <input type="hidden" name="workspaceId" value={w.id} />
            <TextField
              name="name"
              label="Name"
              hint="Which client or computer this token is for, for example work laptop."
              required
              maxlength={100}
              autocomplete="off"
              value={props.values?.name}
            />
            <TextField
              name="expiresInDays"
              label="Valid for (days)"
              type="number"
              min={1}
              max={365}
              inputmode="numeric"
              hint="Empty: the default."
              value={props.values?.expiresInDays}
            />
            <Button>Create device token</Button>
          </Form>
        </section>
      ) : (
        <section aria-labelledby="token-made">
          <h2 id="token-made">Your device token</h2>
          <SecretOnce id="device-token" label={`Device token ${created.name}`} value={created.token} />
          <p>
            {created.expiresAt === undefined ? null : (
              <>
                It expires on <Time at={created.expiresAt} />.{' '}
              </>
            )}
            The settings below already contain it, so this whole page is secret: do not share or save it.
          </p>
        </section>
      )}
      <section aria-labelledby="client-settings">
        <h2 id="client-settings">Settings for your client</h2>
        {created === undefined ? (
          <p>These carry a placeholder. Create a device token above and they come back with it filled in.</p>
        ) : null}
        {props.snippets.map((s) => (
          <Snippet id={`snip-${s.id}`} snippet={s} />
        ))}
      </section>
    </Layout>,
  );
}

export interface PersonalLoginProps extends PageFrame {
  readonly workspace: {
    readonly slug: string;
    readonly name: string;
    readonly storeName?: string | undefined;
  };
  readonly login: {
    readonly state: LoginState;
    readonly authKind?: keyof typeof KIND_TEXT | undefined;
    readonly username?: string | undefined;
    readonly hint?: string | undefined;
    readonly expiresAt?: number | undefined;
  };
  /** The store takes an Adobe ID and nothing else (ADR-0022). */
  readonly adobe?: 'ready' | 'no-app' | 'no-https' | undefined;
  /** The user name that was typed, when the sign-in was refused. Never a secret. */
  readonly values?: { readonly username?: string } | undefined;
}

const KIND_TEXT = {
  oauth: 'integration',
  bearer: 'bearer token',
  login: 'admin user',
  'ims-login': 'Adobe ID',
} as const;

const SECRET = { type: 'password', required: true, maxlength: 4096 } as const;

export function personalLoginPage(props: PersonalLoginProps): string {
  const { workspace: w, login } = props;
  const action = `${workspacePath(w.slug)}/login`;
  const csrf = props.user.csrf;
  const facts: [string, JSX.Element | string][] = [['State', <LoginBadge state={login.state} />]];
  if (w.storeName !== undefined) facts.unshift(['Store', w.storeName]);
  if (login.authKind !== undefined) facts.push(['Kind', KIND_TEXT[login.authKind]]);
  if (login.username !== undefined) facts.push(['User name', login.username]);
  if (login.hint !== undefined) facts.push(['Ends in', <code>{login.hint}</code>]);
  if (login.expiresAt !== undefined) facts.push(['Until', <Time at={login.expiresAt} />]);
  return renderPage(
    <Layout
      title="My store login"
      user={props.user}
      current="/account"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={`My store login: ${w.name}`}
        lead={`What this workspace signs in to the store with, for you only.${props.adobe === undefined ? ' Choose one of the three ways below.' : ''}`}
        actions={
          <LinkButton href={workspacePath(w.slug)} variant="secondary">
            Back to the workspace
          </LinkButton>
        }
      />
      <Facts items={facts} />

      {props.adobe === undefined ? (
        <StoreLogins action={action} csrf={csrf} username={props.values?.username} />
      ) : (
        <AdobeLogin state={props.adobe} href={`${workspacePath(w.slug)}/adobe`} />
      )}

      {login.state === 'none' ? null : (
        <section aria-labelledby="remove">
          <h2 id="remove">Remove</h2>
          <DangerForm
            action={`${action}/delete`}
            csrf={csrf}
            id="delete-login"
            warning="Delete my store login. Clients using this workspace stop working until I sign in again."
            submit="Delete my login"
          />
        </section>
      )}
    </Layout>,
  );
}

function AdobeLogin(props: {
  readonly state: 'ready' | 'no-app' | 'no-https';
  readonly href: string;
}): JSX.Element {
  return (
    <section aria-labelledby="by-adobe">
      <h2 id="by-adobe">Adobe ID</h2>
      {props.state === 'ready' ? (
        <>
          <p>
            You sign in at Adobe and come back here. This server gets a token that acts as you in this store,
            and never your password. It ends after a day at most; then you sign in again here.
          </p>
          <p>
            <LinkButton href={props.href}>Sign in with Adobe ID</LinkButton>
          </p>
        </>
      ) : (
        <p class="warning">
          {props.state === 'no-app'
            ? 'This store has no Adobe app to sign in with yet. Ask an owner of this server to add one under Credentials.'
            : 'Adobe only sends people back to an https address, and this server has none. Tell its administrator.'}
        </p>
      )}
      <p class="hint">
        Adobe Commerce as a Cloud Service is supported experimentally. This project is not affiliated with
        Adobe.
      </p>
    </section>
  );
}

function StoreLogins(props: {
  readonly action: string;
  readonly csrf: string;
  readonly username?: string | undefined;
}): JSX.Element {
  const { action, csrf } = props;
  return (
    <>
      <section aria-labelledby="by-integration">
        <h2 id="by-integration">Integration</h2>
        <p>The four values of an integration made in the store.</p>
        <Form action={action} csrf={csrf} label="Save an integration">
          <input type="hidden" name="authKind" value="oauth" />
          <TextField name="consumerKey" label="Consumer key" {...SECRET} />
          <TextField name="consumerSecret" label="Consumer secret" {...SECRET} />
          <TextField name="accessToken" label="Access token" {...SECRET} />
          <TextField name="accessTokenSecret" label="Access token secret" {...SECRET} />
          <Button>Save integration</Button>
        </Form>
      </section>

      <section aria-labelledby="by-token">
        <h2 id="by-token">Bearer token</h2>
        <Form action={action} csrf={csrf} label="Save a bearer token">
          <input type="hidden" name="authKind" value="bearer" />
          <TextField name="token" label="Token" {...SECRET} />
          <Button>Save token</Button>
        </Form>
      </section>

      <section aria-labelledby="by-admin">
        <h2 id="by-admin">Admin user of the store</h2>
        <p>
          Your password and the code are used once, to sign in, and are not kept. The store gives a token;
          when it ends, you sign in again here.
        </p>
        <p class="warning">
          A store locks an account after a few wrong tries. Check what you type before you send it. Of the
          second factors, only Google Authenticator codes work.
        </p>
        <Form action={action} csrf={csrf} label="Sign in as an admin user">
          <input type="hidden" name="authKind" value="login" />
          <TextField
            name="username"
            label="User name"
            required
            maxlength={200}
            autocomplete="off"
            spellcheck={false}
            value={props.username}
          />
          <TextField name="password" label="Password" {...SECRET} />
          <TextField
            name="code"
            label="One-time code"
            type="password"
            maxlength={10}
            inputmode="numeric"
            autocomplete="one-time-code"
            hint="Only if the store asks for one."
          />
          <Button>Sign in to the store</Button>
        </Form>
      </section>
    </>
  );
}

export interface DeviceItem {
  readonly id: string;
  readonly name: string;
  readonly workspaceName: string;
  readonly createdAt: number;
  readonly lastUsedAt?: number | undefined;
  readonly expiresAt?: number | undefined;
  readonly status: 'live' | 'expired' | 'revoked';
  /** Made by approving an app (ADR-0020). */
  readonly app?: AppIdentity | undefined;
}

export interface DevicesProps extends PageFrame {
  readonly items: readonly DeviceItem[];
  readonly next?: string | undefined;
}

export function devicesPage(props: DevicesProps): string {
  return renderPage(
    <Layout
      title="My devices"
      user={props.user}
      current="/account/devices"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="My devices"
        lead="The device tokens made for you and the apps you approved. Revoke one you no longer use: it stops working at once."
      />
      <DataTable
        caption="Your device tokens"
        rows={props.items}
        next={nextHref('/account/devices', {}, props.next)}
        empty={
          <>
            You have no device tokens. Make one on the page of a workspace under{' '}
            <a href="/account">My workspaces</a>.
          </>
        }
        columns={[
          {
            header: 'Name',
            cell: (d: DeviceItem) =>
              d.app === undefined ? (
                d.name
              ) : (
                <>
                  {d.name} <Badge tone="info">approved app</Badge>
                  <br />
                  {appLabel(d.app)}
                </>
              ),
          },
          { header: 'Workspace', cell: (d) => d.workspaceName },
          { header: 'Created', cell: (d) => <Time at={d.createdAt} /> },
          {
            header: 'Last used',
            cell: (d) => (d.lastUsedAt === undefined ? 'never' : <Time at={d.lastUsedAt} />),
          },
          {
            header: 'Expires',
            cell: (d) => (d.expiresAt === undefined ? 'never' : <Time at={d.expiresAt} />),
          },
          {
            header: 'Status',
            cell: (d) => <Badge tone={d.status === 'live' ? 'ok' : 'muted'}>{d.status}</Badge>,
          },
          {
            header: 'Action',
            cell: (d) =>
              d.status === 'live' ? (
                <DangerForm
                  action={`/account/devices/${enc(d.id)}/revoke`}
                  csrf={props.user.csrf}
                  id={`revoke-${d.id}`}
                  warning="Revoke this token. The client using it stops working at once."
                  submit="Revoke"
                />
              ) : null,
          },
        ]}
      />
    </Layout>,
  );
}

export interface SessionItem {
  readonly id: string;
  readonly provider: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly current: boolean;
}

export interface SessionsProps extends PageFrame {
  readonly items: readonly SessionItem[];
  readonly next?: string | undefined;
}

export function sessionsPage(props: SessionsProps): string {
  return renderPage(
    <Layout
      title="My sessions"
      user={props.user}
      current="/account/sessions"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader title="My sessions" lead="The browsers where you are signed in to this server." />
      <DataTable
        caption="Your sessions"
        rows={props.items}
        next={nextHref('/account/sessions', {}, props.next)}
        empty="No sessions."
        columns={[
          { header: 'Signed in with', cell: (s: SessionItem) => s.provider },
          { header: 'Started', cell: (s) => <Time at={s.createdAt} /> },
          { header: 'Last seen', cell: (s) => <Time at={s.lastSeenAt} /> },
          {
            header: 'Action',
            cell: (s) =>
              s.current ? (
                <Badge tone="info">this browser</Badge>
              ) : (
                <DangerForm
                  action={`/account/sessions/${enc(s.id)}/end`}
                  csrf={props.user.csrf}
                  id={`end-${s.id}`}
                  warning="Sign out that browser."
                  submit="Sign out"
                />
              ),
          },
        ]}
      />
    </Layout>,
  );
}

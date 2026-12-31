// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The consent page, its error pages and the apps of the server (ADR-0020). The name an app gives itself is hostile text: shown
// escaped and cleaned, never as a link, always beside what was verified about it.
import { forTerminal } from '@storeadmin-bridge/core';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  Button,
  Checkbox,
  DangerForm,
  DataTable,
  Facts,
  Form,
  Layout,
  type LayoutUser,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  type PanelRole,
  Time,
} from '../components.tsx';
import { appReturnHref, localHref } from '../href.ts';
import { renderPage } from '../render.ts';

export type AppKind = 'cimd' | 'dcr';

/** Who an app is: the name is its own claim, the host was verified (`cimd` only). */
export interface AppIdentity {
  readonly kind: AppKind;
  readonly name?: string;
  readonly verifiedHost?: string;
}

/** Where the answer goes. `label`: a host, or the scheme of a native app. */
export interface ReturnTarget {
  readonly kind: 'web' | 'loopback' | 'native';
  readonly label: string;
}

/** Fields of the consent form, beside `CSRF_FIELD`. */
export const REQUEST_FIELD = 'request';
export const DECISION_FIELD = 'decision';
export const CUSTOMER_DATA_FIELD = 'customerData';
export const WRITES_FIELD = 'writes';

export interface ConsentPageProps {
  readonly app: AppIdentity;
  readonly returnTo: ReturnTarget;
  readonly workspace: { readonly name: string; readonly slug: string; readonly storeName?: string };
  /** What the app gets, `core` included. Titles of ours, and of extensions an owner installed. */
  readonly packs: readonly { readonly id: string; readonly title: string }[];
  readonly extensions: readonly { readonly id: string; readonly title: string; readonly version: string }[];
  /** The box, not ticked. False: workspace or grant do not allow it, and the page says that none is shown. */
  readonly offerCustomerData: boolean;
  /** The box for proposing changes, not ticked. Absent: nothing here lets this person do that. */
  readonly offerWrites?: { readonly clientApproves: boolean };
  /** Codes the grant is limited to. */
  readonly storeLimit?: { readonly websites: readonly string[]; readonly storeViews: readonly string[] };
  /** Personal workspaces: whether this person has added their own store login, and where to. */
  readonly personalLogin?: { readonly state: 'none' | 'ended' | 'valid'; readonly href: string };
  readonly person: { readonly name: string; readonly email: string; readonly role: PanelRole };
  readonly days: number;
  /** `decision` is `approve` or `deny`. */
  readonly form: { readonly action: string; readonly csrf: string; readonly request: string };
}

export type OAuthPageError =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_redirect_uri'
  | 'client_disabled'
  | 'self_registration_off'
  | 'request_expired'
  | 'device_cap'
  | 'rate_limited'
  | 'access_denied';

export interface OAuthErrorPageProps {
  readonly code: OAuthPageError;
  readonly user?: LayoutUser;
  /** The verified way back to the app. Leaving needs a click. */
  readonly returnTo?: { readonly href: string; readonly label: string };
}

export interface AppRow extends AppIdentity {
  readonly id: string;
  readonly liveDevices: number;
  readonly createdAt: number;
  readonly lastUsedAt?: number;
  readonly disabledAt?: number;
}

export interface AppsPageProps extends PageFrame {
  readonly items: readonly AppRow[];
  readonly next?: string | undefined;
  /** False: `SAB_OAUTH` is off, and the page says how to switch it on. */
  readonly served: boolean;
  readonly selfRegistration: boolean;
  /** `SAB_OAUTH_CLIENT_HOSTS`; empty for any public host. */
  readonly clientHosts: readonly string[];
}

const NAME_MAX = 60;
const APPS = '/admin/apps';

/** One line, capped by code points, hidden characters written out: a mark is never cut in half. */
function clean(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return forTerminal(chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join(''));
}

const appName = (app: AppIdentity): string => clean(app.name ?? '', NAME_MAX) || 'Unnamed app';

/** The host that was checked, only for an app that is described at an address. */
const checkedHost = (app: AppIdentity): string | undefined =>
  app.kind === 'cimd' && app.verifiedHost !== undefined ? clean(app.verifiedHost, 253) : undefined;

/**
 * `<name> (from <host>)`, or `<name> (not verified)`. Plain text. A name loses its brackets here, so that it cannot carry
 * such an ending of its own.
 */
export function appLabel(app: AppIdentity): string {
  const host = checkedHost(app);
  const name = appName({ ...app, name: (app.name ?? '').replace(/[\p{Ps}\p{Pe}]/gu, ' ') });
  return host === undefined ? `${name} (not verified)` : `${name} (from ${host})`;
}

// ---------------------------------------------------------------------------------------------------------------
// Consent

function AppAsking(props: { readonly app: AppIdentity }): JSX.Element {
  const host = checkedHost(props.app);
  return (
    <section class="card" aria-labelledby="who-h">
      <h2 id="who-h">Who is asking</h2>
      <Facts
        items={[
          ['Name it gives itself', appName(props.app)],
          [
            'Verified address',
            host === undefined ? <Badge tone="error">not verified</Badge> : <strong>{host}</strong>,
          ],
        ]}
      />
      {host === undefined ? (
        <p class="warning">
          This app is not verified. It registered itself on this server, and anybody can do that under any
          name. Approve only if you just started this yourself, from an app you trust.
        </p>
      ) : (
        <p class="hint">
          The description of the app was read from this address. The name is only what the app calls itself.
        </p>
      )}
    </section>
  );
}

function returnsTo(target: ReturnTarget): string {
  const label = clean(target.label, 253);
  if (target.kind === 'loopback') return 'an app on this computer';
  if (target.kind === 'native') return `an app on this device that opens "${label}" links`;
  return label;
}

export function consentPage(props: ConsentPageProps): string {
  const { workspace: w, person, storeLimit, personalLogin, form } = props;
  const facts: [string, JSX.Element | string][] = [
    ['The answer goes to', returnsTo(props.returnTo)],
    [
      'Workspace',
      <>
        {w.name} (<code>{w.slug}</code>)
      </>,
    ],
  ];
  if (w.storeName !== undefined) facts.push(['Store', w.storeName]);
  if (storeLimit !== undefined) {
    if (storeLimit.websites.length > 0)
      facts.push(['Only these websites', <code>{storeLimit.websites.join(', ')}</code>]);
    if (storeLimit.storeViews.length > 0)
      facts.push(['Only these store views', <code>{storeLimit.storeViews.join(', ')}</code>]);
  }
  facts.push(['Signed in as', `${person.name} (${person.email})`]);
  return renderPage(
    <Layout title="Allow an app" user={{ name: person.name, role: person.role, csrf: form.csrf }}>
      <PageHeader title="Allow this app to read your store?" />
      <AppAsking app={props.app} />
      <Facts items={facts} />

      <section aria-labelledby="gets-h">
        <h2 id="gets-h">What the app gets</h2>
        <p>It can read with these. It cannot change anything in the store.</p>
        <h3>Packs</h3>
        <ul class="items">
          {props.packs.map((p) => (
            <li>{p.title}</li>
          ))}
        </ul>
        {props.extensions.length === 0 ? null : (
          <>
            <h3>Extensions</h3>
            <ul class="items">
              {props.extensions.map((e) => (
                <li>{`${e.title}, version ${e.version}`}</li>
              ))}
            </ul>
          </>
        )}
        <p>
          Packs and extensions added to your access in this workspace later are there for this app too,
          without asking you again.
        </p>
        <p>
          The app receives text from the store and can pass it on, for example to an AI service. This server
          does not control what the app does with it.
        </p>
      </section>

      {personalLogin === undefined || personalLogin.state === 'valid' ? null : (
        <p class="warning">
          {personalLogin.state === 'ended'
            ? 'Your store login for this workspace has ended.'
            : 'You have not added your store login for this workspace.'}{' '}
          The app gets no answers from the store until you do.{' '}
          <a href={localHref(personalLogin.href)}>Add my store login</a>, then start again from the app.
        </p>
      )}

      <p>
        The approval lasts at most {props.days} days, and ends after 30 days without use. You can end it at
        any time under <a href="/account/devices">My devices</a>.
      </p>

      <Form action={form.action} csrf={form.csrf} label="Your decision">
        <input type="hidden" name={REQUEST_FIELD} value={form.request} />
        {props.offerCustomerData ? (
          <Checkbox
            name={CUSTOMER_DATA_FIELD}
            label="Also give this app customer data"
            hint="Names, addresses, email addresses and other details of customers. Hidden unless you tick this."
          />
        ) : (
          <p>
            Customer data is hidden: this app does not get names, addresses or other details of customers.
          </p>
        )}
        {props.offerWrites === undefined ? null : (
          <Checkbox
            name={WRITES_FIELD}
            label="Also let this app propose changes to the store"
            hint={
              props.offerWrites.clientApproves
                ? 'A person approves each change. In this workspace the app itself may ask you, and this server cannot tell your answer from one the app gives by itself: tick this only for an app you trust to change the store.'
                : 'Nothing changes until you approve it on a page of this server, one change at a time.'
            }
          />
        )}
        {/* Enter in a form presses its first submit button, so Decline comes first: a stray key never approves. */}
        <div class="actions">
          <Button name={DECISION_FIELD} value="deny" variant="secondary">
            Decline
          </Button>
          <Button name={DECISION_FIELD} value="approve">
            Approve
          </Button>
        </div>
      </Form>
    </Layout>,
  );
}

/**
 * The answer to the form: a page that goes on to the app by itself, with a link for when it cannot. Not a redirect,
 * because browsers hold every further redirect of the app against our `form-action`, and we cannot know those.
 */
export function returnPage(props: {
  readonly approved: boolean;
  readonly user: LayoutUser;
  readonly returnTo: { readonly href: string; readonly label: string };
}): string {
  const href = appReturnHref(props.returnTo.href);
  if (href === undefined) throw new TypeError('not a way back to an app');
  const title = props.approved ? 'Approved' : 'Declined';
  return renderPage(
    <Layout title={title} user={props.user} forwardTo={href}>
      <PageHeader title={title} />
      <p>
        {props.approved
          ? 'You are going back to the app.'
          : 'Nothing was shared. You are going back to the app.'}
      </p>
      <p>
        <a class="button button-secondary" href={href} rel="noreferrer">
          {`Return to ${clean(props.returnTo.label, 253)}`}
        </a>
      </p>
      <p>If the app is open already, you can close this page.</p>
    </Layout>,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Error pages

const ERRORS: Readonly<Record<OAuthPageError, readonly [title: string, text: string]>> = {
  invalid_request: [
    'This link is not valid',
    'The address the app opened is not complete or not correct. Nothing was shared. Start again from the app.',
  ],
  invalid_client: [
    'The app could not be checked',
    'The app is not known here, or its description could not be read. Nothing was shared. Try again later, or ask whoever runs this server.',
  ],
  invalid_redirect_uri: [
    'The app asked for an unknown return address',
    'It asked to get the answer at an address it has not registered. Nothing was shared and you were not sent there.',
  ],
  client_disabled: [
    'This app is disabled',
    'An owner of this server has disabled this app. Ask an owner if you need it.',
  ],
  self_registration_off: [
    'This app cannot connect',
    'This server does not accept apps that register themselves. Ask an owner of this server.',
  ],
  request_expired: [
    'This form expired',
    'It works once, for a few minutes. Nothing was shared. Start again from the app.',
  ],
  device_cap: [
    'You have 10 devices already',
    'That is the limit. Nothing was shared. Revoke one you no longer use, then start again from the app.',
  ],
  rate_limited: ['Too many attempts', 'Wait a minute, then start again from the app.'],
  access_denied: [
    'You have no access to this workspace',
    'Nothing was shared. Ask an admin of this server for access.',
  ],
};

export function oauthErrorPage(props: OAuthErrorPageProps): string {
  const [title, text] = ERRORS[props.code] ?? ERRORS.invalid_request;
  const back = props.returnTo === undefined ? undefined : appReturnHref(props.returnTo.href);
  return renderPage(
    <Layout title={title} user={props.user}>
      <PageHeader title={title} />
      <p>{text}</p>
      {props.code === 'device_cap' ? (
        <p>
          <LinkButton href="/account/devices">Go to my devices</LinkButton>
        </p>
      ) : null}
      {back === undefined ? null : (
        <p>
          <a class="button button-secondary" href={back} rel="noreferrer">
            {`Return to ${clean(props.returnTo?.label ?? '', 253)}`}
          </a>
        </p>
      )}
      <p>
        <a href="/">Back to the start</a>
      </p>
    </Layout>,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// /admin/apps

function AppStatus(props: { readonly disabledAt: number | undefined }): JSX.Element {
  return props.disabledAt === undefined ? (
    <Badge tone="ok">enabled</Badge>
  ) : (
    <>
      <Badge tone="muted">disabled</Badge> <Time at={props.disabledAt} />
    </>
  );
}

function AppAction(props: { readonly app: AppRow; readonly csrf: string }): JSX.Element {
  const { app, csrf } = props;
  const base = `${APPS}/${encodeURIComponent(app.id)}`;
  return app.disabledAt === undefined ? (
    <DangerForm
      action={`${base}/disable`}
      csrf={csrf}
      id={`disable-${app.id}`}
      warning="Disable this app. Every approval of it ends and it stops working at once."
      submit="Disable"
    />
  ) : (
    <Form action={`${base}/enable`} csrf={csrf} label={`Enable ${appLabel(app)}`}>
      <Button variant="secondary">Enable</Button>
    </Form>
  );
}

export function appsPage(props: AppsPageProps): string {
  const owner = props.user.role === 'owner';
  const csrf = props.user.csrf;
  return renderPage(
    <Layout title="Apps" user={props.user} current={APPS} flash={props.flash} problem={props.problem}>
      <PageHeader
        title="Apps"
        lead="Apps that connect to this server by signing in, without a token to paste."
      />
      {props.served ? null : (
        <div class="flash flash-info">
          <p>
            Apps cannot connect this way now. To switch it on, set <code>SAB_OAUTH=true</code> where the
            server runs, with a sign-in provider configured, and restart it.
          </p>
        </div>
      )}
      <DataTable
        caption="Apps"
        rows={props.items}
        next={nextHref(APPS, {}, props.next)}
        empty="No app has asked to connect yet."
        columns={[
          { header: 'App', cell: (a: AppRow) => appLabel(a) },
          {
            header: 'Checked',
            cell: (a) =>
              checkedHost(a) === undefined ? (
                <Badge tone="error">not verified</Badge>
              ) : (
                <Badge tone="info">verified address</Badge>
              ),
          },
          { header: 'Live devices', cell: (a) => String(a.liveDevices) },
          { header: 'Added', cell: (a) => <Time at={a.createdAt} /> },
          {
            header: 'Last used',
            cell: (a) => (a.lastUsedAt === undefined ? 'never' : <Time at={a.lastUsedAt} />),
          },
          { header: 'Status', cell: (a) => <AppStatus disabledAt={a.disabledAt} /> },
          ...(owner ? [{ header: 'Action', cell: (a: AppRow) => <AppAction app={a} csrf={csrf} /> }] : []),
        ]}
      />
      {owner ? null : <p class="muted">Only an owner can change these.</p>}

      <section aria-labelledby="self-h">
        <h2 id="self-h">Self-registration</h2>
        <p>
          Self-registration is <strong>{props.selfRegistration ? 'on' : 'off'}</strong>. When it is on,
          anybody can register an app under any name, also the name of a well-known one, and it is shown as
          not verified. Switch it on only for an app that cannot connect without it. Apps already connected go
          on when it is switched off.
        </p>
        {owner ? (
          <Form action={`${APPS}/settings`} csrf={csrf} label="Self-registration">
            <input type="hidden" name="selfRegistrationWas" value={props.selfRegistration ? 'on' : 'off'} />
            <Checkbox
              name="selfRegistration"
              label="Let apps register themselves"
              checked={props.selfRegistration}
            />
            <Button>Save</Button>
          </Form>
        ) : null}
      </section>

      <section aria-labelledby="hosts-h">
        <h2 id="hosts-h">Allowed app addresses</h2>
        {props.clientHosts.length === 0 ? (
          <p>
            An app at any public host may ask. Set <code>SAB_OAUTH_CLIENT_HOSTS</code> where the server runs
            to limit them.
          </p>
        ) : (
          <>
            <p>
              Only apps at these hosts may ask (<code>SAB_OAUTH_CLIENT_HOSTS</code>):
            </p>
            <ul class="items">
              {props.clientHosts.map((h) => (
                <li>
                  <code>{h}</code>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </Layout>,
  );
}

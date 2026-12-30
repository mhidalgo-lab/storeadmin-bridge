// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The sign-in page and the error page. There is no setup page (ADR-0019).
import { Layout, type LayoutUser, PageHeader } from './components.tsx';
import { localHref } from './href.ts';
import { renderPage } from './render.ts';

export type ProviderId = 'google' | 'github' | 'oidc' | 'cf-access';

export interface ProviderButton {
  readonly id: ProviderId;
  readonly label: string;
  /** `/auth/start/<id>`, with the return path when there is one. */
  readonly href: string;
}

export type SignInNotice =
  | 'refused'
  | 'signed-out'
  | 'expired'
  | 'none-configured'
  | 'reauth'
  | 'reauth-stale'
  | 'reauth-old'
  | 'try-again'
  | 'all-ended';

export interface SignInProps {
  readonly providers: readonly ProviderButton[];
  readonly notice?: SignInNotice | undefined;
  /** Where to leave Cloudflare Access, so that it asks for a new login. A path of this origin. */
  readonly accessLogoutHref?: string | undefined;
}

export interface ErrorPageProps {
  readonly status: number;
  readonly title: string;
  readonly message: string;
  /** Signed-in person: the page offers sign-out. */
  readonly user?: LayoutUser | undefined;
}

/** A fixed sentence for each notice. A refusal never says why. */
const NOTICES: Readonly<Record<SignInNotice, { readonly kind: 'info' | 'error'; readonly text: string }>> = {
  refused: {
    kind: 'error',
    text: 'Sign-in was not completed. If you expected access, ask an owner or admin of this server.',
  },
  'signed-out': { kind: 'info', text: 'You have been signed out.' },
  expired: { kind: 'info', text: 'Your session ended. Sign in again to continue.' },
  'none-configured': {
    kind: 'error',
    text: 'No sign-in method is configured on this server. Ask whoever runs it.',
  },
  reauth: { kind: 'info', text: 'Confirm it is you: sign in again to continue.' },
  'reauth-stale': {
    kind: 'error',
    text: 'Cloudflare Access still holds your earlier login. Sign out of Cloudflare Access, then sign in again.',
  },
  'reauth-old': {
    kind: 'error',
    text: 'Your provider still reports your earlier sign-in. Sign out at the provider, then sign in again.',
  },
  'try-again': {
    kind: 'error',
    text: 'That sign-in took too long or did not start on this page. Press the button again.',
  },
  'all-ended': { kind: 'info', text: 'Every session on this server was ended. Sign in again.' },
};

export function signInPage(props: SignInProps): string {
  const key = props.providers.length === 0 ? 'none-configured' : props.notice;
  const notice = key === undefined ? undefined : NOTICES[key];
  return renderPage(
    <Layout title="Sign in">
      <PageHeader title="Sign in" />
      {notice ? (
        <div class={`flash flash-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      ) : null}
      {props.providers.length === 0 ? null : (
        <ul class="providers" aria-label="Sign-in methods">
          {props.providers.map((p) => (
            <li>
              <a class="button" href={localHref(p.href)}>
                {`Continue with ${p.label}`}
              </a>
            </li>
          ))}
        </ul>
      )}
      {props.accessLogoutHref === undefined ? null : (
        <p>
          Cloudflare Access can reuse an earlier login without asking. If it does not ask you to sign in,{' '}
          <a href={localHref(props.accessLogoutHref)}>sign out of Cloudflare Access</a> first. That ends your
          Access session for every application behind it.
        </p>
      )}
      <p class="muted">
        An unofficial server for Adobe Commerce and Magento Open Source. It is not affiliated with Adobe.
      </p>
    </Layout>,
  );
}

export function errorPage(props: ErrorPageProps): string {
  return renderPage(
    <Layout title={props.title} user={props.user}>
      <PageHeader title={props.title} />
      <p>{props.message}</p>
      <p class="muted">
        <small>{`Error ${props.status}`}</small>
      </p>
      <p>
        <a href="/">Back to the start</a>
      </p>
    </Layout>,
  );
}

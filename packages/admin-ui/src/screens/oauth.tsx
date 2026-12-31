// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The consent page, its error pages and the apps of the server (ADR-0020). The name an app gives itself is hostile text: shown
// escaped and cleaned, never as a link, always beside what was verified about it.
import type { LayoutUser, PageFrame, PanelRole } from '../components.tsx';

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

export interface ConsentPageProps {
  readonly app: AppIdentity;
  readonly returnTo: ReturnTarget;
  readonly workspace: { readonly name: string; readonly slug: string; readonly storeName?: string };
  /** What the app gets, `core` included. Titles of ours, and of extensions an owner installed. */
  readonly packs: readonly { readonly id: string; readonly title: string }[];
  readonly extensions: readonly { readonly id: string; readonly title: string; readonly version: string }[];
  /** The box, not ticked. False: workspace or grant do not allow it, and the page says that none is shown. */
  readonly offerCustomerData: boolean;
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

// Implemented by the panel task: consentPage, oauthErrorPage, appsPage, appLabel.
export declare function consentPage(props: ConsentPageProps): string;
export declare function oauthErrorPage(props: OAuthErrorPageProps): string;
export declare function appsPage(props: AppsPageProps): string;
/** `<name> (from <host>)`, or `<name> (not verified)`. Plain text. */
export declare function appLabel(app: AppIdentity): string;

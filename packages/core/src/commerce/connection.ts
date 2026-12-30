// SPDX-License-Identifier: Apache-2.0
// A connection: one store, how to sign in to it, and what a project allows on it (ADR-0004).
import type { Secret } from '../secret.ts';

export const PLATFORMS = ['self-managed', 'saas'] as const;
export type Platform = (typeof PLATFORMS)[number];

export type Credential =
  | {
      readonly kind: 'oauth';
      readonly consumerKey: Secret;
      readonly consumerSecret: Secret;
      readonly accessToken: Secret;
      readonly accessTokenSecret: Secret;
    }
  | { readonly kind: 'bearer'; readonly token: Secret }
  /**
   * Without a password the server cannot sign in by itself: a person signs in, with the `login` command or in the
   * browser. `token`: what they got; it is used until it ends.
   */
  | {
      readonly kind: 'admin';
      readonly username: string;
      readonly password?: Secret;
      readonly token?: Secret;
    };

/** The websites and store views a person may see, by code (ADR-0017). At least one code in total. */
export interface StoreLimit {
  readonly websites: readonly string[];
  readonly storeViews: readonly string[];
}

export interface Connection {
  readonly name: string;
  /**
   * What limits, sign-ins and caches are kept by. A host that serves several projects must set it, because their names
   * may be the same. Changes with every new credential. Absent: the name.
   */
  readonly key?: string;
  /** Without a trailing slash, such as `https://store.example.com` or `https://example.com/shop`. */
  readonly url: string;
  readonly platform: Platform;
  /** Absent for `saas`, which is not supported yet, and for a person who has not added their `personal` one. */
  readonly credential?: Credential;
  /** The credential is of the person who calls and of nobody else (ADR-0019). */
  readonly personal?: boolean;
  /** Code of the store view used when a call names none. Absent: the store's own default. */
  readonly storeView?: string;
  /** Packs switched on. Absent: the default ones. */
  readonly packs?: readonly string[];
  /** Ids of the extensions switched on. Absent: none. */
  readonly extensions?: readonly string[];
  /** Show personal data of customers. */
  readonly customerData: boolean;
  /** Absent: the whole store. */
  readonly storeLimit?: StoreLimit;
}

export const CONNECTION_NAME_RE: RegExp = /^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/;
/** Magento's own rule for store view codes. */
export const STORE_VIEW_RE: RegExp = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;
export const PACK_NAME_RE: RegExp = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const LOOPBACK_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

/** The address in its stored form, or what is wrong with it. The message never repeats the address. */
export function normaliseStoreUrl(input: string): { readonly url: string } | { readonly problem: string } {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { problem: 'is not a valid address: use one like https://store.example.com' };
  }
  if (u.username !== '' || u.password !== '') return { problem: 'must not contain a user name or password' };
  if (u.search !== '' || u.hash !== '') return { problem: 'must not contain "?" or "#"' };
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK_RE.test(u.hostname)))
    return { problem: 'must start with https:// (http:// only for a store on this computer)' };
  const path = u.pathname.replace(/\/+$/, '');
  if (/\/(?:rest|graphql)(?:\/|$)/i.test(path))
    return { problem: 'must be the address of the storefront, without /rest or /graphql' };
  return { url: u.origin + path };
}

/** What a person needs to recognise a connection. Holds no secret. */
export function signInOf(c: Connection): string {
  if (c.credential === undefined) return 'none';
  return { oauth: 'integration (OAuth)', bearer: 'integration (bearer token)', admin: 'admin user' }[
    c.credential.kind
  ];
}

export function describeConnection(c: Connection): Record<string, unknown> {
  return {
    name: c.name,
    url: c.url,
    platform: c.platform,
    signIn: signInOf(c),
    storeView: c.storeView ?? '(store default)',
    customerData: c.customerData,
  };
}

/** What limiters, sign-ins and caches of a connection are kept by. */
export const connectionKey = (c: Connection): string => c.key ?? c.name;

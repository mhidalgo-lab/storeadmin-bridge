// SPDX-License-Identifier: Apache-2.0
// The apps that connect by signing in, and the switch of self-registration (ADR-0020). Owners and admins read; only an
// owner changes.
import { cimdHost } from '@storeadmin-bridge/auth';
import type { OAuthClientRecord, OAuthClientView } from '@storeadmin-bridge/storage';
import { OAuthAudit, oauthServed, SELF_REGISTRATION_SETTING, selfRegistrationOn } from '../oauth/settings.ts';
import { conflict, notFound } from './errors.ts';
import { listBody, pageRequest, type Req, type Route } from './frame.ts';
import { OAuthSettingsPut, PageQuery } from './schemas.ts';

/** An app as the API shows it: never the hash of its secret. */
export type AppView = Omit<OAuthClientRecord, 'secretHash'> & {
  /** The host its description was read from, which is what was verified. */
  readonly verifiedHost?: string;
  readonly liveDevices?: number;
};

function appView(client: OAuthClientRecord | OAuthClientView): AppView {
  const { secretHash: _secretHash, ...rest } = client;
  const host = client.kind === 'cimd' ? cimdHost(client.clientId) : undefined;
  return { ...rest, ...(host === undefined ? {} : { verifiedHost: host }) };
}

export interface OAuthSettingsView {
  readonly selfRegistration: boolean;
  readonly served: boolean;
  readonly clientHosts: readonly string[];
}

async function settings(q: Req): Promise<OAuthSettingsView> {
  return {
    selfRegistration: await selfRegistrationOn(q.deps.storage),
    served: oauthServed(q.deps.config),
    clientHosts: q.deps.config.oauth?.clientHosts ?? [],
  };
}

/** Disabling ends the devices of the app, in the same batch as the audit row. */
async function change(q: Req, to: 'disable' | 'enable'): Promise<AppView> {
  const { clients } = q.deps.storage.oauth;
  const id = q.id('app');
  q.note({ targetId: id });
  if ((await clients.get(id)) === undefined) throw notFound('app');
  const opts = { audit: q.audit() };
  const done = to === 'disable' ? await clients.disable(id, q.now, opts) : await clients.enable(id, opts);
  if (!done) throw conflict(`This app is already ${to}d.`, 'Nothing to do.');
  return appView((await clients.get(id)) as OAuthClientRecord);
}

export function oauthRoutes(route: Route): void {
  const owner = { ownerOnly: true, recent: true } as const;

  route('GET', '/oauth/clients', {}, async (q) => ({
    body: listBody(await q.deps.storage.oauth.clients.list(pageRequest(q.query(PageQuery)), q.now), appView),
  }));

  route('POST', '/oauth/clients/:id/disable', { ...owner, action: OAuthAudit.clientDisable }, async (q) => ({
    body: await change(q, 'disable'),
  }));
  route('POST', '/oauth/clients/:id/enable', { ...owner, action: OAuthAudit.clientEnable }, async (q) => ({
    body: await change(q, 'enable'),
  }));

  route('GET', '/oauth/settings', {}, async (q) => ({ body: await settings(q) }));

  route('PUT', '/oauth/settings', { ...owner, action: OAuthAudit.settingsSet }, async (q) => {
    const { selfRegistration } = await q.body(OAuthSettingsPut);
    await q.deps.storage.settings.set(SELF_REGISTRATION_SETTING, selfRegistration ? 'on' : 'off', {
      audit: q.audit(),
    });
    return { body: await settings(q) };
  });
}

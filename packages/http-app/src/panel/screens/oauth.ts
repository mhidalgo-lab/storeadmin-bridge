// SPDX-License-Identifier: Apache-2.0
// `/admin/apps`: the apps that connect by signing in. Each form runs an operation of the admin API.
import { type AppRow, appsPage } from '@storeadmin-bridge/admin-ui';
import type { AppView, OAuthSettingsView } from '../../admin/oauth.ts';
import type { Problem, Screens, View } from '../frame.ts';
import { after, changedBox, confirmed, done, frameOf } from './common.ts';

const APPS = '/admin/apps';
const ROWS = '25';

async function apps(view: View, problem?: Problem): Promise<string> {
  const page = await view.run<{ items: AppView[]; next?: string }>('GET', '/oauth/clients', {
    query: { limit: ROWS, after: problem === undefined ? after(view) : undefined },
  });
  const settings = await view.run<OAuthSettingsView>('GET', '/oauth/settings');
  return appsPage({
    ...frameOf(view, problem),
    items: page.items.map(
      ({ id, kind, name, verifiedHost, liveDevices, createdAt, lastUsedAt, disabledAt }): AppRow => ({
        id,
        kind,
        ...(name === undefined ? {} : { name }),
        ...(verifiedHost === undefined ? {} : { verifiedHost }),
        liveDevices: liveDevices ?? 0,
        createdAt,
        ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
        ...(disabledAt === undefined ? {} : { disabledAt }),
      }),
    ),
    next: page.next,
    served: settings.served,
    selfRegistration: settings.selfRegistration,
    clientHosts: settings.clientHosts,
  });
}

export function oauthScreens(on: Screens): void {
  on.page(APPS, (view) => apps(view));

  on.form(
    `${APPS}/:id/disable`,
    async (form) => {
      confirmed(form);
      await form.run('POST', '/oauth/clients/:id/disable', { params: { id: form.param('id') } });
      return done(APPS, 'app_disabled');
    },
    { again: apps },
  );

  on.form(
    `${APPS}/:id/enable`,
    async (form) => {
      await form.run('POST', '/oauth/clients/:id/enable', { params: { id: form.param('id') } });
      return done(APPS, 'app_enabled');
    },
    { again: apps },
  );

  on.form(
    `${APPS}/settings`,
    async (form) => {
      const selfRegistration = changedBox(form, 'selfRegistration');
      if (selfRegistration !== undefined)
        await form.run('PUT', '/oauth/settings', { body: { selfRegistration } });
      return done(APPS, 'app_settings_saved');
    },
    { again: apps },
  );
}

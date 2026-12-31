// SPDX-License-Identifier: Apache-2.0
// The OAuth 2.1 authorization server of the team server (ADR-0020). Mounted only while OAuth is served: otherwise none
// of these paths exists.
import {
  authorizationServerMetadata,
  createClientMetadataFetch,
  isWorkspaceSlug,
  protectedResourceMetadata,
} from '@storeadmin-bridge/auth';
import type { FetchLike } from '@storeadmin-bridge/core';
import type { AppDeps } from '../deps.ts';
import type { Kit } from '../panel/frame.ts';
import type { AppServices } from '../services.ts';
import { mountAuthorize } from './authorize.ts';
import type { OAuthApp, OAuthKit } from './context.ts';
import { oauthJson, preflight } from './http.ts';
import { mountRegister } from './register.ts';
import { oauthServed, selfRegistrationOn } from './settings.ts';
import { mountToken } from './token.ts';

export function mountOAuth(app: OAuthApp, deps: AppDeps, services: AppServices, panel: Kit): void {
  if (!oauthServed(deps.config)) return;
  // Bound, because a runtime refuses its own function when another object calls it.
  const platform: FetchLike = globalThis.fetch.bind(globalThis);
  const kit: OAuthKit = {
    deps,
    services,
    origin: panel.origin,
    panel,
    metadataFetch: createClientMetadataFetch({
      fetch: deps.clientMetadataFetch ?? platform,
      testMode: deps.config.testMode,
      allowedHosts: deps.config.oauth?.clientHosts ?? [],
      ...(deps.resolvesToPrivate === undefined ? {} : { resolvesToPrivate: deps.resolvesToPrivate }),
    }),
  };

  app.options('/.well-known/oauth-authorization-server', () => preflight('GET, OPTIONS'));
  app.options('/.well-known/oauth-protected-resource/w/:slug/mcp', () => preflight('GET, OPTIONS'));
  app.options('/oauth/token', () => preflight('POST, OPTIONS'));
  app.options('/oauth/revoke', () => preflight('POST, OPTIONS'));
  app.options('/oauth/register', async (c) =>
    (await selfRegistrationOn(deps.storage)) ? preflight('POST, OPTIONS') : c.notFound(),
  );

  app.get('/.well-known/oauth-authorization-server', async () =>
    oauthJson(
      200,
      authorizationServerMetadata(kit.origin, {
        selfRegistration: await selfRegistrationOn(deps.storage),
      }),
    ),
  );
  // The same for every well-formed name, so that it does not tell which workspaces exist.
  app.get('/.well-known/oauth-protected-resource/w/:slug/mcp', (c) => {
    const slug = c.req.param('slug');
    if (!isWorkspaceSlug(slug)) return c.notFound();
    return oauthJson(200, protectedResourceMetadata(kit.origin, slug));
  });

  mountAuthorize(app, kit);
  mountToken(app, kit);
  mountRegister(app, kit);
}

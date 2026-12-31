// SPDX-License-Identifier: Apache-2.0
// The panel (ADR-0019): there only when the operator has configured a sign-in.
import { assetResponse } from '@storeadmin-bridge/admin-ui';
import type { AppDeps } from '../deps.ts';
import { parsePublicUrl } from '../security.ts';
import type { AppServices } from '../services.ts';
import { authRoutes } from './auth.ts';
import { createKit, createScreens, type Kit, type PanelApp } from './frame.ts';
import { screens } from './screens/index.ts';

/** The admin API and whatever else is asked for under it: JSON, never the panel. */
const isApiPath = (path: string): boolean => /^\/admin\/api(?:\/|$)/.test(path);

/** Whether a decoded path is a page of the panel, and so gets its headers. The consent page is one. */
export const isPanelPath = (path: string): boolean =>
  path === '/' ||
  path === '/oauth/authorize' ||
  (/^\/(?:auth|account|admin)(?:\/|$)/.test(path) && !isApiPath(path));

export function mountPanel(app: PanelApp, deps: AppDeps, services: AppServices): Kit | undefined {
  const { identity, publicUrl } = deps.config;
  if (identity === undefined || identity.providers.length === 0) return undefined;
  const kit = createKit(deps, services, parsePublicUrl(publicUrl).origin);
  app.get('/assets/*', (c) => assetResponse(new URL(c.req.url).pathname) ?? c.notFound());
  authRoutes(app, kit, identity);
  screens(createScreens(app, kit));
  const missing = () => kit.problem(404, 'Not found', 'There is no such page.');
  for (const area of ['/auth/*', '/account/*', '/admin/*'])
    app.all(area, (c, next) => (isApiPath(c.req.path) ? next() : missing()));
  return kit;
}

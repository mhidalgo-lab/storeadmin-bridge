// SPDX-License-Identifier: Apache-2.0
// Where `/admin/api/v1` is mounted (ADR-0016). Admin bearer tokens only, JSON only, strict bodies, capped, a rate limit
// per token and an audit row for every change. The app around it adds the security headers, the Host, Origin and plain
// http checks and the time limit.
import { Hono } from 'hono';
import type { AppDeps } from '../deps.ts';
import { errorResponse } from '../http.ts';
import type { AppServices } from '../services.ts';
import { auditRoutes } from './audit.ts';
import { extensionRoutes } from './extensions.ts';
import { createRouter } from './frame.ts';
import { keyRotationRoutes } from './key-rotation.ts';
import { storeRoutes } from './stores.ts';
import { tokenRoutes } from './tokens.ts';
import { userRoutes } from './users.ts';
import { workspaceRoutes } from './workspaces.ts';

export const ADMIN_PATH = '/admin/api/v1';

export function adminApi(deps: AppDeps, services: AppServices): Hono {
  const app = new Hono();
  const route = createRouter(app, deps, services);
  userRoutes(route);
  storeRoutes(route);
  workspaceRoutes(route);
  extensionRoutes(route);
  tokenRoutes(route);
  auditRoutes(route);
  keyRotationRoutes(route);
  app.all('*', () => errorResponse(404, 'SAB_NOT_FOUND', 'There is no such admin API route.'));
  return app;
}

// SPDX-License-Identifier: Apache-2.0
// Where `/admin/api/v1` is mounted (ADR-0016). Admin bearer tokens only, JSON only, strict bodies, capped, a rate limit
// per token and an audit row for every change. The app around it adds the security headers, the Host, Origin and plain
// http checks and the time limit.
import { Hono } from 'hono';
import type { AppDeps } from '../deps.ts';
import { errorResponse } from '../http.ts';
import type { AppServices } from '../services.ts';
import { approvalRoutes } from './approvals.ts';
import { auditRoutes } from './audit.ts';
import { configRoutes } from './config.ts';
import { extensionRoutes } from './extensions.ts';
import type { Operation, Route } from './frame.ts';
import { keyRotationRoutes } from './key-rotation.ts';
import { oauthRoutes } from './oauth.ts';
import { ownRoutes } from './own.ts';
import { personalCredentialRoutes } from './personal-credentials.ts';
import { createRouter } from './router.ts';
import { sessionRoutes } from './sessions.ts';
import { storeRoutes } from './stores.ts';
import { tokenRoutes } from './tokens.ts';
import { userRoutes } from './users.ts';
import { workspaceRoutes } from './workspaces.ts';

export const ADMIN_PATH = '/admin/api/v1';

/** Every operation of this server, by `METHOD /path`. */
export function operations(): ReadonlyMap<string, Operation> {
  const all = new Map<string, Operation>();
  const route: Route = (method, path, spec, handler) =>
    void all.set(`${method} ${path}`, { method, path, spec, handler });
  userRoutes(route);
  storeRoutes(route);
  workspaceRoutes(route);
  extensionRoutes(route);
  tokenRoutes(route);
  personalCredentialRoutes(route);
  sessionRoutes(route);
  auditRoutes(route);
  configRoutes(route);
  keyRotationRoutes(route);
  oauthRoutes(route);
  ownRoutes(route);
  approvalRoutes(route);
  return all;
}

export function adminApi(deps: AppDeps, services: AppServices): Hono {
  const app = new Hono();
  const serve = createRouter(app, deps, services);
  for (const op of operations().values()) if (op.spec.own !== true) serve(op);
  app.all('*', () => errorResponse(404, 'SAB_NOT_FOUND', 'There is no such admin API route.'));
  return app;
}

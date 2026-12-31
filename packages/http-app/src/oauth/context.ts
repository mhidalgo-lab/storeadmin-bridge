// SPDX-License-Identifier: Apache-2.0
import type { ClientMetadataFetch } from '@storeadmin-bridge/auth';
import type { Context, Hono } from 'hono';
import type { AppDeps } from '../deps.ts';
import type { AppVariables } from '../mcp.ts';
import type { Kit } from '../panel/frame.ts';
import type { AppServices } from '../services.ts';

export type OAuthApp = Hono<{ Variables: AppVariables }>;
export type OAuthContext = Context<{ Variables: AppVariables }>;

/** What every OAuth route needs, made once for each app. */
export interface OAuthKit {
  readonly deps: AppDeps;
  readonly services: AppServices;
  /** The issuer: the origin of the public URL. */
  readonly origin: string;
  readonly panel: Kit;
  readonly metadataFetch: ClientMetadataFetch;
}

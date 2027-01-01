// SPDX-License-Identifier: Apache-2.0
// The team server as one web-standard app (ADR-0016). The admin API is mounted in `admin.ts`.
export {
  isAllowedDomain,
  isLoopbackHost,
  isPrivateAddress,
  type StoreUrlPolicy,
  storeUrlProblems,
} from './addresses.ts';
export { bootstrapOwner } from './admin/bootstrap.ts';
export { ADMIN_PATH, adminApi, operations } from './admin/index.ts';
export { createApp } from './app.ts';
export { appendAudit, LONGEST_IDLE_MS, purgeAudit, type ToolAuditContext } from './audit.ts';
export { checkStores, storeProblems } from './boot.ts';
export * from './code.ts';
export { HttpCode } from './codes.ts';
export { CONFIG_FILE_MAX_BYTES } from './config-transfer/format.ts';
export {
  type AppConfig,
  type AppDeps,
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_RATE_LIMITS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_WRITE_LIMIT_SERVER,
  type RateLimits,
  type WritesConfig,
} from './deps.ts';
export {
  busy,
  errorResponse,
  type HttpErrorOptions,
  rateLimited,
  retryAfterSeconds,
  unauthorized,
} from './http.ts';
export { createLineThrottle, type LineThrottle, suppressedField } from './line-throttle.ts';
export type { AppVariables } from './mcp.ts';
export { OAuthAudit, oauthServed } from './oauth/settings.ts';
export { createRegistries, type Registries } from './registries.ts';
export { clientBucket, failureBucket } from './security.ts';
export { createSecurityLog, type KnownRefusal, type SecurityLog } from './security-log.ts';
export { type AppServices, createAppServices, type FailedSignIns, WINDOW_MS } from './services.ts';
export { createStoreAccess, personalLoginPath, type StoreAccess } from './stores.ts';
export { createWorkspaces, LOOK, type WorkspaceState, type Workspaces } from './workspaces.ts';

// SPDX-License-Identifier: Apache-2.0
// The panel's pages (ADR-0019): pure functions from props to a full HTML document. No storage, no `fetch`, no sessions.
// Rules for screens: docs/dev/admin-ui.md.

export {
  ASSET_BASE,
  ASSET_CACHE_CONTROL,
  ASSETS,
  assetHref,
  assetResponse,
  type StaticAsset,
} from './assets.ts';
export {
  type ErrorPageProps,
  errorPage,
  type ProviderButton,
  type ProviderId,
  type SignInNotice,
  type SignInProps,
  signInPage,
} from './auth-pages.tsx';
export {
  CONFIRM_FIELD,
  CSRF_FIELD,
  CURSOR_PARAM,
  type LayoutUser,
  NAV_ITEMS,
  type PageFrame,
  type PanelRole,
  type Problem,
  UNOFFICIAL,
} from './components.tsx';
export {
  FLASH_MESSAGES,
  FLASH_PARAM,
  type FlashCode,
  type FlashKind,
  type FlashMessage,
  flashFromQuery,
  flashLocation,
} from './flash.ts';
export { PANEL_CSP, PERMISSIONS_POLICY, panelHeaders } from './headers.ts';
export { localHref } from './href.ts';
export * from './screens/account.tsx';
export * from './screens/approvals.tsx';
export * from './screens/audit.tsx';
export * from './screens/extensions.tsx';
export * from './screens/grants.tsx';
export type { ExtensionDiff, Inspection, ToolView } from './screens/manifest.tsx';
export * from './screens/oauth.tsx';
export * from './screens/overview.tsx';
export * from './screens/people.tsx';
export { type QuotaUsageProps, type QuotaValues, quotaUsagePage, type UsageRow } from './screens/quotas.tsx';
export * from './screens/resources.tsx';
export * from './screens/workspaces.tsx';
export * from './snippets.ts';

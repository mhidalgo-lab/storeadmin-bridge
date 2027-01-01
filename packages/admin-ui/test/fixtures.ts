// SPDX-License-Identifier: Apache-2.0
// Props of every page with a hostile string in every data field.
import * as ui from '../src/index.ts';
import { HOSTILE as H } from './helpers.ts';

const user = { name: H, role: 'owner' as const, csrf: H };
const frame = {
  user,
  flash: { kind: 'error' as const, text: H },
  problem: { message: H, hint: H, details: [H] },
};
const named = { id: H, name: H };
const version = { extensionId: H, version: H, digest: H, title: H, installedAt: 0 };
const ref = { version: H, digest: H };
const userRow = { id: H, name: H, email: H, role: 'member' as const, createdAt: 0, disabled: false };
const token = {
  id: H,
  kind: 'device' as const,
  name: H,
  userId: H,
  userName: H,
  workspaceId: H,
  workspaceName: H,
  createdAt: 0,
  expiresAt: 1,
  lastUsedAt: 2,
  status: 'live' as const,
  app: true,
};
const credential = {
  id: H,
  name: H,
  storeName: H,
  authKind: 'admin' as const,
  username: H,
  hint: H,
  validation: { checkedAt: 0, status: 'failed' as const, errorCode: H },
  createdAt: 0,
};
const workspace = {
  id: H,
  slug: H,
  name: H,
  mode: 'shared' as const,
  storeName: H,
  credentialName: H,
  customerData: true,
};
const pack = { id: H, title: H, description: H };
const inspection: ui.Inspection = {
  requires: [H],
  operations: [{ name: H, request: H, params: { [H]: H }, answer: H, search: { [H]: [H] } }],
  lookups: [{ field: H }],
  tools: [
    {
      name: H,
      title: H,
      description: H,
      operation: H,
      request: H,
      arguments: [{ name: H, required: true, sentAs: H, values: [H], description: H }],
      fields: [H],
      personalData: [H],
      storeScope: H,
      write: {
        request: H,
        appliesTo: H,
        body: [{ path: H, source: H }],
        before: { request: H, compare: [H] },
        boxes: [H],
        irreversible: true,
      },
    },
  ],
};
const diff: ui.ExtensionDiff = {
  writes: [{ tool: H, new: true, what: H }],
  tools: { added: [H], removed: [H], changed: [{ name: H, what: [H] }] },
  paths: { added: [H], removed: [H] },
  fields: { added: [H], removed: [H] },
  personalData: { added: [H], unmarked: [H] },
  scope: [{ tool: H, from: H, to: H }],
  descriptions: [{ tool: H, text: H }],
};
const preview: ui.ExtensionPreview = {
  extensionId: H,
  from: ref,
  to: { ...ref, title: H },
  ...diff,
  catalogue: { before: 1, after: 2, limit: 60_000 },
};

export const PROPS = {
  signInPage: {
    providers: [{ id: 'oidc', label: H, href: '/auth/start/oidc' }],
    notice: 'refused',
    accessLogoutHref: '/cdn-cgi/access/logout',
  } satisfies ui.SignInProps,
  errorPage: { status: 404, title: H, message: H, user } satisfies ui.ErrorPageProps,
  accountWorkspacesPage: {
    ...frame,
    items: [{ slug: H, name: H, mode: 'personal', login: 'ended' }],
    next: H,
  } satisfies ui.AccountWorkspacesProps,
  connectPage: {
    ...frame,
    workspace: { id: H, slug: H, name: H, mode: 'personal', login: 'none' },
    mcpUrl: H,
    snippets: ui.clientSnippets({ name: H, url: H, token: H }),
    oauth: true,
    created: { token: H, name: H, expiresAt: 0 },
  } satisfies ui.ConnectProps,
  personalLoginPage: {
    ...frame,
    workspace: { slug: H, name: H, storeName: H },
    login: { state: 'valid', authKind: 'login', username: H, hint: H, expiresAt: 0 },
  } satisfies ui.PersonalLoginProps,
  devicesPage: {
    ...frame,
    items: [
      {
        id: H,
        name: H,
        workspaceName: H,
        createdAt: 0,
        status: 'live',
        app: { kind: 'cimd', name: H, verifiedHost: H },
      },
    ],
    next: H,
  } satisfies ui.DevicesProps,
  sessionsPage: {
    ...frame,
    items: [{ id: H, provider: H, createdAt: 0, lastSeenAt: 0, current: false }],
    next: H,
  } satisfies ui.SessionsProps,
  consentPage: {
    app: { kind: 'cimd', name: H, verifiedHost: H },
    returnTo: { kind: 'native', label: H },
    workspace: { name: H, slug: H, storeName: H },
    packs: [{ id: H, title: H }],
    extensions: [{ id: H, title: H, version: H }],
    offerCustomerData: true,
    storeLimit: { websites: [H], storeViews: [H] },
    personalLogin: { state: 'none', href: '/account/workspaces/shop/login' },
    person: { name: H, email: H, role: 'member' },
    days: 90,
    form: { action: '/oauth/authorize', csrf: H, request: H },
  } satisfies ui.ConsentPageProps,
  oauthErrorPage: {
    code: 'request_expired',
    user,
    returnTo: { href: H, label: H },
  } satisfies ui.OAuthErrorPageProps,
  returnPage: {
    approved: true,
    user,
    returnTo: { href: 'https://app.example/cb?code=a', label: H },
  },
  appsPage: {
    ...frame,
    items: [
      { id: 'a', kind: 'cimd', name: H, verifiedHost: H, liveDevices: 1, createdAt: 0, lastUsedAt: 1 },
      { id: 'b', kind: 'dcr', name: H, liveDevices: 0, createdAt: 0, disabledAt: 2 },
    ],
    next: H,
    served: false,
    selfRegistration: true,
    clientHosts: [H],
  } satisfies ui.AppsPageProps,
  overviewPage: {
    ...frame,
    has: { store: true, credential: false, workspace: false, person: false, grant: false },
  } satisfies ui.OverviewProps,
  usersPage: { ...frame, rows: [userRow], next: H } satisfies ui.UsersProps,
  userCreatePage: { ...frame, values: { name: H, email: H, role: H } } satisfies ui.UserCreateProps,
  userDetailPage: {
    ...frame,
    person: userRow,
    self: false,
    identity: { provider: H, email: H, createdAt: 0, lastSignInAt: 1 },
    grants: [{ workspaceId: H, workspaceName: H, customerData: true }],
    otherWorkspaces: [named],
    tokens: [token],
    moreTokens: true,
    logins: [{ id: H, workspaceName: H, createdAt: 0 }],
  } satisfies ui.UserDetailProps,
  tokensPage: {
    ...frame,
    rows: [token],
    filters: { userId: H, workspaceId: H },
    people: [named],
    workspaces: [named],
    next: H,
  } satisfies ui.TokensProps,
  tokenCreatePage: {
    ...frame,
    people: [{ id: H, name: H, email: H }],
    workspaces: [named],
    values: { userId: H, workspaceId: H, name: H, expiresInDays: H },
  } satisfies ui.TokenCreateProps,
  tokenCreatedPage: { ...frame, token: H, name: H } satisfies ui.TokenCreatedProps,
  storesPage: {
    ...frame,
    rows: [{ id: H, name: H, url: H, createdAt: 0 }],
    values: { name: H, url: H },
    next: H,
  } satisfies ui.StoresProps,
  credentialsPage: { ...frame, rows: [credential], next: H } satisfies ui.CredentialsProps,
  credentialCreatePage: {
    ...frame,
    stores: [
      { ...named, url: H },
      { ...named, url: 'https://na1.api.commerce.adobe.com/t' },
    ],
    adobeCallback: H,
    values: { authKind: 'ims-app', clientId: H, orgId: H },
  } satisfies ui.CredentialCreateProps,
  credentialPage: { ...frame, credential } satisfies ui.CredentialDetailProps,
  approvalsPage: {
    ...frame,
    enabled: false,
    rows: [{ id: H, summary: H, workspaceName: H, expiresAt: 0 }],
  } satisfies ui.ApprovalsProps,
  approvalPage: {
    ...frame,
    id: H,
    state: 'pending',
    tool: H,
    summary: H,
    changes: [{ label: H, before: H, after: H }],
    confirmations: [{ key: 'box', title: H }],
    notes: [H],
    workspaceName: H,
    store: { name: H, url: H },
    device: H,
    expiresAt: 0,
    minutesLeft: 3,
    possible: true,
  } satisfies ui.ApprovalProps,
  workspacesPage: { ...frame, rows: [workspace], next: H } satisfies ui.WorkspacesProps,
  workspaceCreatePage: {
    ...frame,
    stores: [named],
    credentials: [{ id: H, name: H, storeName: H }],
    packs: [{ ...pack, byDefault: true }],
  } satisfies ui.WorkspaceCreateProps,
  workspacePage: {
    ...frame,
    workspace: { ...workspace, storeView: H, credentialId: H, createdAt: 0 },
    credentials: [named],
    packs: [{ ...pack, on: true, tools: [H], characters: 100 }],
    extensions: [
      {
        extensionId: H,
        title: H,
        on: { ...ref, tools: [H], characters: 10, previous: ref },
        installed: [{ version: H, digest: `${H}2` }],
      },
    ],
    catalogue: { characters: 70_000, limit: 60_000 },
    people: [{ userId: H, name: H, email: H, customerData: true, limited: true, writes: true }],
    morePeople: true,
    others: [{ userId: H, name: H, email: H }],
  } satisfies ui.WorkspaceDetailProps,
  libraryPage: { ...frame, versions: [version], next: H } satisfies ui.LibraryProps,
  quotaUsagePage: {
    ...frame,
    workspace: { id: H, name: H },
    rows: [
      {
        userId: H,
        person: H,
        quotas: { callsPerDay: 10, upstreamPerMonth: 'unlimited' },
        usage: { callsDay: 1, callsMonth: 2, upstreamDay: 3, upstreamMonth: 4 },
      },
      { userId: `${H}2`, person: H, quotas: {} },
    ],
    next: H,
    dayResetsAt: 0,
    monthResetsAt: 0,
  } satisfies ui.QuotaUsageProps,
  extensionReviewPage: {
    ...frame,
    manifest: `</textarea>${H}`,
    review: {
      ...inspection,
      extensionId: H,
      version: H,
      title: H,
      digest: H,
      installed: false,
      characters: 10,
      warnings: [H],
      from: ref,
      changes: diff,
    },
  } satisfies ui.ExtensionReviewProps,
  extensionPage: {
    ...frame,
    version,
    characters: 10,
    warnings: [H],
    inspection,
    usedIn: [named],
  } satisfies ui.ExtensionDetailProps,
  extensionPreviewPage: { ...frame, workspace: named, preview } satisfies ui.ExtensionPreviewProps,
  grantPage: {
    ...frame,
    workspace: { id: H, name: H, customerData: true },
    person: { id: H, name: H, email: H },
    grant: {
      id: H,
      packs: [H],
      extensions: [H],
      customerData: true,
      storeLimit: { websites: [H], storeViews: [H] },
    },
    packs: [pack],
    extensions: [{ extensionId: H, title: H, personalData: [H] }],
    canEdit: true,
  } satisfies ui.GrantProps,
  auditPage: {
    ...frame,
    rows: [
      {
        seq: 1,
        at: 0,
        kind: 'admin',
        action: H,
        outcome: 'ok',
        user: named,
        workspace: named,
        targetId: H,
        extensionId: H,
        extensionVersion: H,
        extensionDigest: H,
        previousDigest: H,
        argNames: [H],
        errorCode: H,
        upstreamRequests: 1,
        durationMs: 2,
      },
    ],
    filters: { workspace: H, user: H, extension: H, since: H },
    workspaces: [named],
    people: [named],
    next: H,
  } satisfies ui.AuditProps,
};

export type PageName = keyof typeof PROPS;

export const render = <N extends PageName>(name: N, over: object = {}): string =>
  // biome-ignore lint/performance/noDynamicNamespaceImportAccess: a test renders every page by name.
  (ui[name] as (p: object) => string)({ ...PROPS[name], ...over });

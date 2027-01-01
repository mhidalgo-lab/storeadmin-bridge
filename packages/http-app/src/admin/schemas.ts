// SPDX-License-Identifier: Apache-2.0
// Request shapes of the admin API. Every object is strict: an unknown field is refused, so nothing a route does not
// name can be set. Our refinements carry messages that never hold input.
import { MAX_SECRET_CHARS } from '@storeadmin-bridge/auth';
import {
  BUILT_IN_PACKS,
  CORE_PACK,
  IMS_CLIENT_ID_RE,
  IMS_ORG_ID_RE,
  STORE_VIEW_RE,
} from '@storeadmin-bridge/core';
import { MAX_QUOTA } from '@storeadmin-bridge/storage';
import { z } from 'zod';

const LABEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Control, format (bidi, zero width) and line separator characters have no place in a label that lists show. */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** The packs a workspace or a grant can name; `core` is always on. */
export const PACK_IDS: readonly string[] = BUILT_IN_PACKS.map((p) => p.id).filter((id) => id !== CORE_PACK);
const MAX_CODES = 100;

export const label = z.string().refine((s) => LABEL_RE.test(s), {
  message: 'must be 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter',
});

export const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !UNSAFE_RE.test(s), { message: 'must not contain control characters' });

export const email = z
  .string()
  .trim()
  .max(254)
  .transform((s) => s.toLowerCase())
  .refine((s) => EMAIL_RE.test(s) && !UNSAFE_RE.test(s), { message: 'must be an email address' });
export const userName = text(200);
export const role = z.enum(['owner', 'admin', 'member']);

export const RecordId = z.string().regex(/^[a-z]{3}_[a-z2-7]{26}$/, { message: 'must be a record id' });
export const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, { message: 'must be sha256: and 64 digits' });

const unique = (l: readonly string[]) => new Set(l).size === l.length;
export const packs = z
  .array(z.string().refine((s) => PACK_IDS.includes(s), { message: 'must name a built-in pack' }))
  .max(PACK_IDS.length)
  .refine(unique, { message: 'must not repeat a pack' });
export const extensionId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const extensionIds = z
  .array(extensionId)
  .max(50)
  .refine(unique, { message: 'must not repeat an extension' });
export const code = z.string().refine((s) => STORE_VIEW_RE.test(s), {
  message: 'must be a code such as "default": a letter, then letters, digits or "_"',
});
const codes = z.array(code).max(MAX_CODES).refine(unique, { message: 'must not repeat a code' });
export const storeLimit = z
  .strictObject({ websites: codes.default([]), storeViews: codes.default([]) })
  .refine((l) => l.websites.length + l.storeViews.length > 0, {
    message: 'must name a website or a store view',
  });

// Quotas (ADR-0028), field by field: in a change, a field left out is kept and `null` removes it.
export const quota = z.number().int().min(1).max(MAX_QUOTA);
const quotaObject = <S extends z.ZodType>(value: S) =>
  z.strictObject({
    callsPerDay: value.optional(),
    callsPerMonth: value.optional(),
    upstreamPerDay: value.optional(),
    upstreamPerMonth: value.optional(),
  });
/** A grant may also lift the workspace's default for one person. */
export const grantQuota = z.union([quota, z.literal('unlimited')], {
  error: 'must be a whole number from 1, or "unlimited"',
});

const someField = { message: 'send at least one field to change' };
const notEmpty = (o: object) => Object.keys(o).length > 0;

export const UserCreate = z.strictObject({ name: userName, email, role: role.default('member') });
export const UserPatch = z
  .strictObject({ name: userName.optional(), role: role.optional(), disabled: z.boolean().optional() })
  .refine(notEmpty, someField);

export const StoreCreate = z.strictObject({ name: label, url: z.string().min(1).max(500) });

/** Tokens and keys hold no spaces; a password may. */
const token = z
  .string()
  .min(1)
  .max(MAX_SECRET_CHARS)
  .refine((s) => !/[\s\p{Cc}]/u.test(s), { message: 'must not contain spaces or control characters' });
const password = z
  .string()
  .min(1)
  .max(MAX_SECRET_CHARS)
  .refine((s) => !/\p{Cc}/u.test(s), { message: 'must not contain control characters' });
const username = text(200);

const oauth = {
  authKind: z.literal('oauth'),
  consumerKey: token,
  consumerSecret: token,
  accessToken: token,
  accessTokenSecret: token,
};
const bearer = { authKind: z.literal('bearer'), token };
const admin = { authKind: z.literal('admin'), username, password };
const imsValues = {
  clientId: z
    .string()
    .refine((s) => IMS_CLIENT_ID_RE.test(s), { message: 'must be the client id of an Adobe credential' }),
  // Sent in a header, where nothing else fits.
  clientSecret: token.refine((s) => /^[!-~]+$/.test(s), {
    message: 'must be plain letters, digits and signs',
  }),
  orgId: z
    .string()
    .refine((s) => IMS_ORG_ID_RE.test(s), { message: 'must be an organization id, which ends in @AdobeOrg' }),
};
const ims = { authKind: z.literal('ims'), ...imsValues };
const imsApp = { authKind: z.literal('ims-app'), ...imsValues };
const about = { storeId: RecordId, name: label };

export const CredentialCreate = z.discriminatedUnion('authKind', [
  z.strictObject({ ...about, ...oauth }),
  z.strictObject({ ...about, ...bearer }),
  z.strictObject({ ...about, ...admin }),
  z.strictObject({ ...about, ...ims }),
  z.strictObject({ ...about, ...imsApp }),
]);
export const SecretReplace = z.discriminatedUnion('authKind', [
  z.strictObject(oauth),
  z.strictObject(bearer),
  z.strictObject(admin),
  z.strictObject(ims),
  z.strictObject(imsApp),
]);

export const workspace = {
  slug: z.string().refine((s) => SLUG_RE.test(s), {
    message: 'must be 1 to 40 lower-case letters, digits or "-", not starting or ending with "-"',
  }),
  name: text(200),
  storeView: code.optional(),
  storeAdminUrl: text(200).optional(),
  packs: packs.optional(),
  customerData: z.boolean().default(false),
  writes: z.boolean().default(false),
  writesExperimental: z.boolean().default(false),
  writeApproval: z.enum(['panel', 'client']).default('panel'),
  quotas: quotaObject(quota).optional(),
};
/** A shared one names a credential, a personal one only a store: each person adds their own login. */
export const WorkspaceCreate = z.union([
  z.strictObject({ ...workspace, mode: z.literal('shared').default('shared'), credentialId: RecordId }),
  z.strictObject({ ...workspace, mode: z.literal('personal'), storeId: RecordId }),
]);
export const WorkspacePatch = z
  .strictObject({
    name: text(200).optional(),
    credentialId: RecordId.optional(),
    storeView: code.nullable().optional(),
    storeAdminUrl: text(200).nullable().optional(),
    packs: packs.optional(),
    customerData: z.boolean().optional(),
    writes: z.boolean().optional(),
    writesExperimental: z.boolean().optional(),
    writeApproval: z.enum(['panel', 'client']).optional(),
    quotas: quotaObject(quota.nullable()).optional(),
  })
  .refine(notEmpty, someField);

const manifest = z.string().min(1).max(524_288);
export const ExtensionReview = z.strictObject({ manifest });
/** `digest`: the one that was reviewed; another text is refused. */
export const ExtensionInstall = z.strictObject({ manifest, digest: Digest.optional() });
/** The version is always named by its digest, never "latest". */
export const ExtensionSet = z.strictObject({ digest: Digest, expect: Digest.nullable() });
/** `digest`: the version that was read; another one may write something else. */
export const ExtensionWrites = z.strictObject({ digest: Digest, writes: z.boolean() });

export const GrantCreate = z.strictObject({
  workspaceId: RecordId,
  userId: RecordId,
  packs: packs.optional(),
  extensions: extensionIds.default([]),
  customerData: z.boolean().default(false),
  writes: z.boolean().default(false),
  storeLimit: storeLimit.optional(),
  quotas: quotaObject(grantQuota).optional(),
});
export const GrantPatch = z
  .strictObject({
    packs: packs.optional(),
    extensions: extensionIds.optional(),
    customerData: z.boolean().optional(),
    writes: z.boolean().optional(),
    /** `null`: the whole store. */
    storeLimit: storeLimit.nullable().optional(),
    quotas: quotaObject(grantQuota.nullable()).optional(),
  })
  .refine(notEmpty, someField);

/** The person's own login of a personal workspace. The password and the code are used once (ADR-0019). */
export const PersonalLogin = z.discriminatedUnion('authKind', [
  z.strictObject(oauth),
  z.strictObject(bearer),
  z.strictObject({
    authKind: z.literal('login'),
    username,
    password,
    code: z
      .string()
      .transform((s) => s.replace(/\s/g, ''))
      .refine((s) => /^\d{6,8}$/.test(s), { message: 'must have 6 digits' })
      .optional(),
  }),
]);
/** What a person brings back from Adobe, and which app they were sent to. */
export const AdobeCode = z.strictObject({ code: z.string().min(1).max(2_048), app: z.string().max(100) });
export const OAuthSettingsPut = z.strictObject({ selfRegistration: z.boolean() });

export const OwnTokenCreate = z.strictObject({
  workspaceId: RecordId,
  name: text(100),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

/** The boxes a person ticked for one change. */
export const ApprovalDecision = z.strictObject({
  confirmed: z.array(z.string().max(41)).max(20).default([]),
});

export const TokenCreate = z.strictObject({
  kind: z.enum(['device', 'admin']).default('device'),
  userId: RecordId,
  workspaceId: RecordId.optional(),
  name: text(100),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

const paging = {
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/, { message: 'must be a whole number from 1 to 100' })
    .transform(Number)
    .optional(),
  after: z.string().min(1).max(512).optional(),
};
export const PageQuery = z.strictObject(paging);
export const CredentialQuery = z.strictObject({ ...paging, storeId: RecordId.optional() });
export const ExtensionQuery = z.strictObject({ ...paging, extensionId: z.string().max(64).optional() });
export const PreviewQuery = z.strictObject({ digest: Digest });
export const GrantQuery = z.strictObject({
  ...paging,
  workspaceId: RecordId.optional(),
  userId: RecordId.optional(),
});
export const TokenQuery = z.strictObject({
  ...paging,
  userId: RecordId.optional(),
  workspaceId: RecordId.optional(),
  kind: z.enum(['device', 'admin']).optional(),
});
export const AuditQuery = z.strictObject({
  ...paging,
  workspace: RecordId.optional(),
  user: RecordId.optional(),
  extension: z.string().max(64).optional(),
  since: z
    .string()
    .regex(/^\d{1,15}$/, { message: 'must be a time in milliseconds' })
    .transform(Number)
    .optional(),
});

/** A configuration file (ADR-0031) as a text, so that the server can refuse what a parsed body would hide. */
export const ConfigImport = z
  .strictObject({
    file: z.string().min(1),
    /** Change records that exist here and differ. Absent: they are left as they are. */
    update: z.boolean().default(false),
    apply: z.boolean().default(false),
    /** The digest of the plan that was shown. Needed to apply. */
    plan: Digest.optional(),
    allowSwitches: z.boolean().default(false),
    allowWiderAccess: z.boolean().default(false),
  })
  .refine((b) => !b.apply || b.plan !== undefined, { message: 'needs the plan of a dry run to apply' });
export const Empty = z.strictObject({});

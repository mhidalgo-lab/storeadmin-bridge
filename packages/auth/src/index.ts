// SPDX-License-Identifier: Apache-2.0
// Sealing and rotation of secrets, access tokens, and the effective access of a request (ADR-0016). Web only.
export {
  assuranceWarnings,
  meetsAssurance,
  REAUTH_MAX_AGE_MS,
  type ReauthFailure,
  reauthFailure,
  sessionAuthTime,
} from './identity/assurance.ts';
// Identity, sign-in state and sessions (ADR-0019).
export {
  createCloudflareAccessProvider,
  isAccessAudience,
  normalizeAccessTeam,
} from './identity/cf-access.ts';
export {
  createIdentityRuntime,
  DEFAULT_OIDC_SCOPES,
  DEFAULT_SESSION_IDLE_MINUTES,
  DEFAULT_SESSION_MAX_HOURS,
  IDENTITY_ENV_KEYS,
  type IdentityConfig,
  type IdentityEnv,
  type IdentityRuntime,
  type ProviderSettings,
  parseIdentityConfig,
  providerHosts,
} from './identity/config.ts';
export {
  IdentityConfigError,
  IdentityError,
  type IdentityErrorCode,
  isIdentityError,
} from './identity/errors.ts';
export { createGitHubProvider } from './identity/github.ts';
export { createGoogleProvider } from './identity/google.ts';
export {
  createIdentityHttp,
  IDP_MAX_RESPONSE_BYTES,
  IDP_TIMEOUT_MS,
  type IdentityHttp,
  type IdentityHttpOptions,
  idpJson,
} from './identity/http.ts';
export { ASYMMETRIC_ALGORITHMS, CLOCK_SKEW_SECONDS, verifyJwt } from './identity/jwt.ts';
export { createOidcProvider } from './identity/oidc.ts';
export {
  emailDomain,
  type RefusalReason,
  resolveSignIn,
  type SignInContext,
  type SignInOutcome,
  type SignInPolicy,
  sanitizeName,
} from './identity/policy.ts';
export {
  cookieNameFor,
  csrfMatches,
  csrfTokenFor,
  INSECURE_SESSION_COOKIE,
  type IssuedSession,
  isRecentAuth,
  issueSession,
  loadSession,
  MAX_SESSIONS_PER_USER,
  parseSessionCookie,
  RECENT_AUTH_WINDOW_MS,
  SESSION_COOKIE,
  type SessionFailure,
  type SessionLimits,
  type SessionLookup,
} from './identity/session.ts';
export {
  INSECURE_SIGNIN_COOKIE,
  openSigninState,
  SIGNIN_COOKIE,
  SIGNIN_STATE_INFO,
  SIGNIN_STATE_TTL_MS,
  type SigninState,
  sealSigninState,
  signinCookieNameFor,
} from './identity/signin-state.ts';
export {
  type AuthorizationRequest,
  type AuthorizationResult,
  canonicalEmail,
  type HeaderIdentityProvider,
  type IdentityProvider,
  type IdentityProviderId,
  type RedirectIdentityProvider,
  type VerifiedIdentity,
} from './identity/types.ts';
export {
  generateMasterKey,
  KeyError,
  type KeyErrorCode,
  Keyring,
  loadKeyring,
  MAX_KEY_VERSION,
  parseMasterKey,
} from './keyring.ts';
export {
  credentialKey,
  type ResolvedAccess,
  ResolveError,
  type ResolveErrorCode,
  resolveAccess,
} from './resolver.ts';
export { type RotateFailure, type RotateOptions, type RotateResult, rotateCredentials } from './rotate.ts';
export {
  parseRotationStatus,
  ROTATION_STATUS_KEY,
  type RotationStatus,
  rotationStatus,
} from './rotation-status.ts';
export { rewrap, seal, sealedVersion, unseal } from './seal.ts';
export {
  type CredentialBinding,
  type CredentialSecrets,
  credentialAad,
  MAX_SECRET_CHARS,
  openCredential,
  openPersonal,
  type PersonalBinding,
  type PersonalSecrets,
  personalAad,
  sealCredential,
  sealPersonal,
} from './secrets.ts';
export {
  ADMIN_TOKEN_PREFIX,
  bearerToken,
  DEFAULT_ADMIN_TOKEN_TTL_MS,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEVICE_TOKEN_PREFIX,
  hashToken,
  isLive,
  MAX_LIVE_TOKENS_PER_USER,
  newToken,
  timingSafeEqualHex,
  tokenKind,
} from './tokens.ts';

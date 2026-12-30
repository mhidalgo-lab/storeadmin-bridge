// SPDX-License-Identifier: Apache-2.0
// Sealing and rotation of secrets, access tokens, and the effective access of a request (ADR-0016). Web only.
export {
  generateMasterKey,
  KeyError,
  type KeyErrorCode,
  Keyring,
  loadKeyring,
  MAX_KEY_VERSION,
  parseMasterKey,
} from './keyring.ts';
export { type ResolvedAccess, ResolveError, type ResolveErrorCode, resolveAccess } from './resolver.ts';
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
  sealCredential,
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

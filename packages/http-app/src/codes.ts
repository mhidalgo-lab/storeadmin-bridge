// SPDX-License-Identifier: Apache-2.0
// Error codes of the HTTP surface, beyond the tool codes of core `ErrorCode`, which are used where they fit. Public
// contract (ADR-0016): only ever added, never renamed. Bodies are `{"error":{"code","message","hint"}}`.
export const HttpCode = {
  /** Every authentication refusal, whatever the reason. */
  Unauthenticated: 'SAB_UNAUTHENTICATED',
  /** Known caller whose role does not allow the action (admin API). */
  Forbidden: 'SAB_FORBIDDEN',
  OriginRefused: 'SAB_ORIGIN_REFUSED',
  /** Duplicate, record in use, last owner, a cap (admin API). */
  Conflict: 'SAB_CONFLICT',
  PayloadTooLarge: 'SAB_PAYLOAD_TOO_LARGE',
  UnsupportedMediaType: 'SAB_UNSUPPORTED_MEDIA_TYPE',
  /** The Host header is not the public one, or a proxy reports plain http. */
  HostRefused: 'SAB_HOST_REFUSED',
  /** The workspace cannot be served now (address outside policy, inconsistent records, unreadable secret). */
  WorkspaceUnavailable: 'SAB_WORKSPACE_UNAVAILABLE',
  /** Storage could not answer a check the request needs: fail closed. */
  ServerBusy: 'SAB_SERVER_BUSY',
  RequestTimeout: 'SAB_REQUEST_TIMEOUT',
  ResponseTooLarge: 'SAB_RESPONSE_TOO_LARGE',
} as const;

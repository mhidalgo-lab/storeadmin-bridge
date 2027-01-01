// SPDX-License-Identifier: Apache-2.0
import { type CallToolResult, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { redact } from './redact.ts';

/**
 * Stable error codes. They are part of the public contract: agents and
 * docs refer to them, so they are only ever added, never renamed or removed.
 */
export const ErrorCode = {
  ConfigMissing: 'SAB_CONFIG_MISSING',
  InputInvalid: 'SAB_INPUT_INVALID',
  NotFound: 'SAB_NOT_FOUND',
  ConnectionUnknown: 'SAB_CONNECTION_UNKNOWN',
  CursorInvalid: 'SAB_CURSOR_INVALID',
  LimitResponseTooLarge: 'SAB_LIMIT_RESPONSE_TOO_LARGE',
  BudgetExhausted: 'SAB_BUDGET_EXHAUSTED',
  NotSupported: 'SAB_NOT_SUPPORTED',
  SignInRequired: 'SAB_SIGN_IN_REQUIRED',
  RateLimited: 'SAB_RATE_LIMITED',
  StoreNotGranted: 'SAB_STORE_NOT_GRANTED',
  WritesOff: 'SAB_WRITES_OFF',
  ApprovalUnavailable: 'SAB_APPROVAL_UNAVAILABLE',
  ApprovalInvalid: 'SAB_APPROVAL_INVALID',
  WriteLimit: 'SAB_WRITE_LIMIT',
  /** A daily or monthly quota of this server on the caller's grant is used up, with when it resets (ADR-0028). */
  QuotaExceeded: 'SAB_QUOTA_EXCEEDED',
  WriteOutcomeUnknown: 'SAB_WRITE_OUTCOME_UNKNOWN',
  UpstreamAuth: 'SAB_UPSTREAM_AUTH',
  UpstreamForbidden: 'SAB_UPSTREAM_FORBIDDEN',
  UpstreamRateLimited: 'SAB_UPSTREAM_RATE_LIMITED',
  UpstreamTimeout: 'SAB_UPSTREAM_TIMEOUT',
  UpstreamUnavailable: 'SAB_UPSTREAM_UNAVAILABLE',
  UpstreamRejected: 'SAB_UPSTREAM_REJECTED',
  UpstreamError: 'SAB_UPSTREAM_ERROR',
  /** The client cancelled the call, or went away before it ended. */
  CallCancelled: 'SAB_CALL_CANCELLED',
  /** This server stopped the call for a reason of its own: shutdown, or access it could not check. */
  CallStopped: 'SAB_CALL_STOPPED',
  /** The access behind the call ended while it ran. */
  AccessEnded: 'SAB_ACCESS_ENDED',
  Internal: 'SAB_INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Who is at fault: the caller (fix the input), upstream (the store), or this server. Unknown codes count as server. */
export type FaultClass = 'caller' | 'upstream' | 'server';

const FAULT: Readonly<Record<ErrorCode, FaultClass>> = {
  SAB_CONFIG_MISSING: 'caller',
  SAB_INPUT_INVALID: 'caller',
  SAB_NOT_FOUND: 'caller',
  SAB_CONNECTION_UNKNOWN: 'caller',
  SAB_CURSOR_INVALID: 'caller',
  SAB_LIMIT_RESPONSE_TOO_LARGE: 'caller',
  SAB_BUDGET_EXHAUSTED: 'caller',
  SAB_NOT_SUPPORTED: 'caller',
  SAB_SIGN_IN_REQUIRED: 'caller',
  SAB_RATE_LIMITED: 'caller',
  SAB_STORE_NOT_GRANTED: 'caller',
  SAB_WRITES_OFF: 'caller',
  SAB_APPROVAL_UNAVAILABLE: 'caller',
  SAB_APPROVAL_INVALID: 'caller',
  SAB_WRITE_LIMIT: 'caller',
  SAB_QUOTA_EXCEEDED: 'caller',
  SAB_WRITE_OUTCOME_UNKNOWN: 'upstream',
  SAB_UPSTREAM_AUTH: 'upstream',
  SAB_UPSTREAM_FORBIDDEN: 'upstream',
  SAB_UPSTREAM_RATE_LIMITED: 'upstream',
  SAB_UPSTREAM_TIMEOUT: 'upstream',
  SAB_UPSTREAM_UNAVAILABLE: 'upstream',
  SAB_UPSTREAM_REJECTED: 'upstream',
  SAB_UPSTREAM_ERROR: 'upstream',
  SAB_CALL_CANCELLED: 'caller',
  SAB_CALL_STOPPED: 'server',
  SAB_ACCESS_ENDED: 'caller',
  SAB_INTERNAL: 'server',
};

export const faultClass = (code: string): FaultClass => FAULT[code as ErrorCode] ?? 'server';

export interface SabErrorOptions {
  /** What the agent (or user) can do about it. Written by us, never upstream text. */
  hint?: string;
  /** Structured details for the agent (never secrets; redacted on output). */
  details?: Record<string, unknown>;
  /**
   * The details were produced here (limits, counts, our own setting names) and hold no upstream text: shown as they
   * are. Default false: details may carry upstream text and are shown only inside the untrusted-data envelope.
   */
  localDetails?: boolean;
  /** Repeating the request cannot help, whatever the code usually means. */
  final?: boolean;
  cause?: unknown;
}

/** An expected, agent-actionable failure. `message` and `hint` must be safe to show to the client. */
export class SabError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly localDetails: boolean;
  readonly final: boolean;
  /** Requests the upstream client had sent for the call that failed with this error; unset outside that client. */
  requestsSent?: number;

  constructor(code: ErrorCode, message: string, options: SabErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SabError';
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
    this.localDetails = options.localDetails === true;
    this.final = options.final === true;
  }
}

export const isSabError = (e: unknown): e is SabError => e instanceof SabError;

/** `_meta` key carrying the error code on tool results, so clients can branch without parsing text. */
export const ERROR_META_KEY = 'storeadmin-bridge/error';

/** Renders details that may contain upstream text inside the untrusted-data envelope. */
export type UntrustedRenderer = (text: string, source: string) => string;

export interface ToolErrorOptions {
  /** Without a renderer, non-local details are withheld rather than shown unwrapped (fail closed). */
  renderUntrusted?: UntrustedRenderer;
}

/**
 * Maps any thrown value to an MCP tool error result (`isError: true`, text `CODE: message`, optional `Hint:`). An
 * unexpected error never leaks its text: it becomes SAB_INTERNAL with the request id as reference.
 */
export function toToolErrorResult(
  error: unknown,
  requestId: string,
  options: ToolErrorOptions = {},
): CallToolResult {
  const err = isSabError(error)
    ? error
    : new SabError(ErrorCode.Internal, `Internal error. Reference: ${requestId}.`);
  const lines = [`${err.code}: ${err.message}`];
  if (err.hint) lines.push(`Hint: ${err.hint}`);
  if (err.details && Object.keys(err.details).length > 0) {
    const body = `Details: ${JSON.stringify(err.details)}`;
    if (err.localDetails) lines.push(body);
    else if (options.renderUntrusted) lines.push(options.renderUntrusted(body, 'error details'));
  }
  return {
    isError: true,
    content: [{ type: 'text', text: redact(lines.join('\n')) }],
    _meta: { [ERROR_META_KEY]: { code: err.code, fault: faultClass(err.code), requestId } },
  };
}

/**
 * A failed resource read or prompt as clients see it: caller faults are `-32602`, everything else `-32603`, with the
 * code in `error.data.code`. Messages are redacted; unknown errors never leak text.
 */
export function toProtocolError(error: unknown): ProtocolError {
  if (isSabError(error)) {
    const data: Record<string, unknown> = { code: error.code };
    if (error.hint) data['hint'] = redact(error.hint);
    return new ProtocolError(
      faultClass(error.code) === 'caller' ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError,
      redact(`${error.code}: ${error.message}${error.hint ? ` Hint: ${error.hint}` : ''}`),
      data,
    );
  }
  return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error while handling the request.', {
    code: ErrorCode.Internal,
  });
}

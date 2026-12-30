// SPDX-License-Identifier: Apache-2.0
// Errors of the admin API: `{"error":{"code","message","hint"}}`, the codes of the HTTP surface and of the tools.
// Messages name our fields, never a value of the request, and never a text of a store.
import { ErrorCode } from '@storeadmin-bridge/core';
import { StorageError } from '@storeadmin-bridge/storage';
import type { ZodError } from 'zod';
import { HttpCode } from '../codes.ts';

export interface ApiErrorOptions {
  readonly hint?: string;
  readonly retryAfterSeconds?: number;
  /** More fields of ours for the error body. */
  readonly fields?: Readonly<Record<string, unknown>>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly options: ApiErrorOptions;

  constructor(status: number, code: string, message: string, options: ApiErrorOptions = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.options = options;
  }
}

/** One answer for every authentication failure, so that it never tells which part failed. */
export const unauthenticated = (): ApiError =>
  new ApiError(401, HttpCode.Unauthenticated, 'Authentication failed.', {
    hint: 'Send an admin token as "Authorization: Bearer saba_...". An owner can make one.',
  });

export const forbidden = (message: string, hint = 'Ask an owner to do this.'): ApiError =>
  new ApiError(403, HttpCode.Forbidden, message, { hint });

export const notFound = (what: string): ApiError =>
  new ApiError(404, ErrorCode.NotFound, `There is no ${what} with that id.`, {
    hint: `List the ${what}s to see those that exist.`,
  });

export const conflict = (message: string, hint: string): ApiError =>
  new ApiError(409, HttpCode.Conflict, message, { hint });

export const invalid = (field: string, problem: string, hint?: string): ApiError =>
  new ApiError(422, ErrorCode.InputInvalid, `${field}: ${problem}.`, hint === undefined ? {} : { hint });

const SAFE_NAME = /^[A-Za-z0-9_]{1,40}$/;

/** Names the field of the first problem and what kind it is. Never repeats what was sent. */
export function fromZod(error: ZodError, part: 'body' | 'query'): ApiError {
  const refuse = (message: string, hint: string) =>
    new ApiError(400, ErrorCode.InputInvalid, message, { hint });
  const issue = error.issues[0];
  if (issue === undefined) return refuse(`The ${part} is not valid.`, 'Send only the documented fields.');
  // Keys of the path are ours or an index; a key of a record would be the caller's.
  const path = issue.path.map(String).filter((k) => SAFE_NAME.test(k));
  if (issue.code === 'unrecognized_keys') {
    const keys = issue.keys.filter((k) => SAFE_NAME.test(k)).slice(0, 3);
    const where = path.length > 0 ? ` in ${path.join('.')}` : '';
    const shown = keys.length > 0 ? `"${keys.join('", "')}"` : 'a field';
    return refuse(`Unknown field${where}: ${shown}.`, 'Send only the documented fields.');
  }
  const field = path.length > 0 ? path.join('.') : part;
  let problem: string;
  switch (issue.code) {
    case 'invalid_type':
      problem = `must be of type ${issue.expected}, and may be required`;
      break;
    case 'too_small':
      problem = `is too small or too short (minimum ${String(issue.minimum)})`;
      break;
    case 'too_big':
      problem = `is too large or too long (maximum ${String(issue.maximum)})`;
      break;
    case 'invalid_value':
      problem = `must be one of: ${issue.values.map(String).join(', ')}`;
      break;
    case 'custom':
      // Messages of our own refinements (schemas.ts); they never hold input.
      problem = issue.message;
      break;
    default:
      problem = 'is not valid';
  }
  return refuse(`${field} ${problem}.`, `Fix "${field}" and send the request again.`);
}

/** Storage messages name our columns, never values. */
export function fromStorage(error: StorageError): ApiError {
  switch (error.code) {
    case 'conflict':
      return conflict(
        `The change clashes with what exists: ${error.message}.`,
        'Check what exists and try again.',
      );
    case 'not-found':
      return new ApiError(404, ErrorCode.NotFound, `Not found: ${error.message}.`, {
        hint: 'Check the ids.',
      });
    case 'invalid':
      return new ApiError(422, ErrorCode.InputInvalid, `Not accepted: ${error.message}.`, {
        hint: 'Check the limits of the field.',
      });
  }
}

export const isStorageError = (e: unknown): e is StorageError => e instanceof StorageError;

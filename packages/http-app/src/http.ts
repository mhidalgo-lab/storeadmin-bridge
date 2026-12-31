// SPDX-License-Identifier: Apache-2.0
// HTTP errors as JSON in our own words: never an upstream string, a stored value or a value of the request.
import { ErrorCode } from '@storeadmin-bridge/core';
import { HttpCode } from './codes.ts';

export interface HttpErrorOptions {
  readonly hint?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra machine-readable fields of ours (limit name, retry time). */
  readonly fields?: Readonly<Record<string, string | number>>;
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  options: HttpErrorOptions = {},
): Response {
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
        ...(options.hint === undefined ? {} : { hint: options.hint }),
        ...(options.fields ?? {}),
      },
    }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8', ...(options.headers ?? {}) } },
  );
}

/** The one answer of every authentication refusal, whatever the reason. Constant on purpose. */
export function unauthorized(challenge = 'Bearer'): Response {
  return errorResponse(401, HttpCode.Unauthenticated, 'Authentication failed.', {
    hint: 'Send a token made for this address as "Authorization: Bearer <token>".',
    headers: { 'www-authenticate': challenge },
  });
}

/** 503 when a check that the request needs could not be made. */
export function busy(): Response {
  return errorResponse(
    503,
    HttpCode.ServerBusy,
    'This server could not complete the check for your request.',
    {
      hint: 'Try again in a few seconds.',
      headers: { 'retry-after': '5' },
    },
  );
}

export const retryAfterSeconds = (resetAt: number, now: number): number =>
  Math.max(1, Math.ceil((resetAt - now) / 1000));

/** 429 for a limit of this server. `limit` names it for programs. */
export function rateLimited(message: string, limit: string, wait: number): Response {
  return errorResponse(429, ErrorCode.RateLimited, message, {
    hint: `Wait ${wait} s and try again.`,
    headers: { 'retry-after': String(wait) },
    fields: { limit, retryAfterSeconds: wait },
  });
}

/** Reads the whole body, at most `max` bytes. Only for a client that has signed in: others make the server hold nothing. */
export async function readBody(
  req: Request,
  max: number,
): Promise<{ text: string } | { problem: 'size' | 'encoding' }> {
  const all = await readBytes(req, max);
  if (all === undefined) return { problem: 'size' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(all) };
  } catch {
    return { problem: 'encoding' };
  }
}

/** The body as it came, at most `max` bytes; undefined when it is larger. */
export async function readBytes(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = req.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return all;
}

export const payloadTooLarge = (): Response =>
  errorResponse(413, HttpCode.PayloadTooLarge, 'The request is larger than this server accepts.', {
    hint: 'Send a smaller request.',
  });

export const tookTooLong = (): Response =>
  errorResponse(504, HttpCode.RequestTimeout, 'The request took longer than this server allows.', {
    hint: 'Ask for less data and try again.',
  });

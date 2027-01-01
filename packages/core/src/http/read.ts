// SPDX-License-Identifier: Apache-2.0
// Bounded response reading (ADR-0010): bodies are capped while streaming, before any parsing.
import { ErrorCode, SabError } from '../errors.ts';

/** Releases a body we will not read, so the connection can be reused. */
export function discard(res: Response): void {
  if (res.body && !res.bodyUsed) res.body.cancel().catch(() => undefined);
}

/** Parses Retry-After (seconds or HTTP date) into milliseconds. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Reads at most `max` bytes. Throws SAB_LIMIT_RESPONSE_TOO_LARGE as soon as the body goes over (before parsing). */
export async function readCapped(res: Response, max: number, hint?: string): Promise<Uint8Array> {
  const tooLarge = () =>
    new SabError(
      ErrorCode.LimitResponseTooLarge,
      'The response of the store is larger than this server allows.',
      {
        hint: hint ?? 'Ask for fewer rows (limit) or narrow the filters.',
        details: { maxBytes: max },
        localDetails: true,
      },
    );
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    discard(res);
    throw tooLarge();
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** The first bytes of a body as JSON, or undefined (error bodies are read small and never trusted). */
export async function readJsonPrefix(res: Response, maxBytes = 8_192): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await readCapped(res, maxBytes)));
  } catch {
    discard(res);
    return undefined;
  }
}

/** Why work was stopped, other than a time limit. */
export type StopReason = 'cancelled' | 'shutdown' | 'unchecked' | 'access_ended';

/** The reason of an abort of `ToolContext.signal`, so that what is recorded says what happened (ADR-0030). */
export class Stop {
  readonly why: StopReason;
  constructor(why: StopReason) {
    this.why = why;
  }
}

const STOPPED: Readonly<Record<StopReason, readonly [ErrorCode, string]>> = {
  cancelled: [ErrorCode.CallCancelled, 'The call was cancelled: the client cancelled it or went away.'],
  shutdown: [ErrorCode.CallStopped, 'This server stopped the call because it is shutting down.'],
  unchecked: [ErrorCode.CallStopped, 'This server stopped the call because it could not check the access.'],
  access_ended: [ErrorCode.AccessEnded, 'This server stopped the call because its access ended.'],
};

/** The error of a signal that was aborted for a named reason; undefined for a time limit and no abort. */
export function stopError(signal: AbortSignal | undefined): SabError | undefined {
  const reason: unknown = signal?.reason;
  if (!(reason instanceof Stop)) return undefined;
  const [code, message] = STOPPED[reason.why];
  return new SabError(code, message);
}

/** The error of a call its host stopped: a named reason, or else the time limit. */
export const stoppedError = (signal: AbortSignal | undefined): SabError =>
  stopError(signal) ?? timeLimitError();

/** The error of a call stopped by the host's time limit (`ToolContext.signal`). Same code as an upstream timeout. */
export function timeLimitError(): SabError {
  return new SabError(
    ErrorCode.UpstreamTimeout,
    'This server stopped the call because its time limit for one request was reached.',
    { hint: 'Ask for less data (fewer rows, a shorter date range) and try again.' },
  );
}

/** Throws the time-limit error when the host's signal has fired. */
export function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw stoppedError(signal);
}

/** A wait that ends early, with the time-limit error, when the host's signal fires. */
export function waitUnlessStopped(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return sleep(ms);
  throwIfStopped(signal);
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(stoppedError(signal));
    signal.addEventListener('abort', stop, { once: true });
    sleep(ms).then(
      () => {
        signal.removeEventListener('abort', stop);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', stop);
        reject(error);
      },
    );
  });
}

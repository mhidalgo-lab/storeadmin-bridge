// SPDX-License-Identifier: Apache-2.0
// Sends one approved change and says what is known of its outcome (ADR-0023). Never repeats one.
import type { ToolContext } from '../context.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import type { WriteTicket } from '../writes/ticket.ts';
import { statusError } from './admin-login.ts';
import { at } from './answer.ts';
import { connectionKey } from './connection.ts';
import {
  NO_ROUTE_RE,
  noSuchRecord,
  type Received,
  receive,
  storeMessage,
  throughGate,
  upstreamDetails,
} from './run.ts';
import { missingPermission, NONCE_RE, type StoreSession } from './session.ts';
import { type WriteInput, type WriteOperation, writeRequest } from './write-operation.ts';

export type Sent =
  | { readonly outcome: 'ok'; readonly response: unknown }
  /** `error`: nothing changed. `unknown`: it was sent, and nobody knows. */
  | { readonly outcome: 'error' | 'unknown'; readonly error: unknown };

const refused = (error: SabError): Sent => ({ outcome: 'error', error });
const unclear = (error: SabError): Sent => ({ outcome: 'unknown', error });

function read(op: WriteOperation, got: Received): Sent {
  const { status, body, json } = got;
  const message = at(body, 'message');
  if (status >= 200 && status < 300) {
    if (!json)
      return unclear(new SabError(ErrorCode.UpstreamError, 'The answer of the store could not be read.'));
    const said = op.refusal?.(body);
    if (said === undefined) return { outcome: 'ok', response: body };
    return refused(
      new SabError(ErrorCode.UpstreamRejected, 'The store refused the change.', {
        hint: 'Nothing changed. Correct the values and propose it again.',
        details: { message: storeMessage(said) ?? '(no message)' },
      }),
    );
  }
  if (status === 401) {
    // Adobe Commerce hides any fault behind this message, also one after it began to write.
    if (typeof message === 'string' && NONCE_RE.test(message)) return unclear(statusError(503));
    return refused(json ? missingPermission() : statusError(401));
  }
  if (status >= 500 || status === 408) return unclear(statusError(status));
  if (status === 404 && json)
    return refused(
      typeof message === 'string' && NO_ROUTE_RE.test(message)
        ? new SabError(ErrorCode.NotSupported, 'This store does not have the endpoint this change needs.')
        : noSuchRecord(),
    );
  if (status === 400 && op.inPieces === true)
    return unclear(
      new SabError(
        ErrorCode.UpstreamRejected,
        'The store stopped with an error and may have saved a part of this change.',
        upstreamDetails(body),
      ),
    );
  if (status === 400)
    return refused(
      new SabError(ErrorCode.UpstreamRejected, 'The store refused the change.', {
        hint: 'Nothing changed. Correct the values and propose it again.',
        ...upstreamDetails(body),
      }),
    );
  return refused(statusError(status));
}

export async function sendWrite(
  ctx: ToolContext,
  session: StoreSession,
  ticket: WriteTicket,
  op: WriteOperation,
  input: WriteInput,
): Promise<Sent> {
  let sent = false;
  try {
    const request = writeRequest(op, input);
    const got = await session.limiter.run(
      () =>
        throughGate(ctx, session, async () =>
          receive(
            await session.write(request, ticket, ctx, () => {
              sent = true;
            }),
            ctx,
          ),
        ),
      ctx.signal,
    );
    return read(op, got);
  } catch (error) {
    // A redirect or a refusal of Adobe is an answer, and a clear one. Everything else after sending is not.
    const clear =
      isSabError(error) &&
      (error.code === ErrorCode.UpstreamRejected || error.code === ErrorCode.UpstreamForbidden);
    return { outcome: sent && !clear ? 'unknown' : 'error', error };
  } finally {
    // Whatever became of it, what was kept of this store may be from before (ADR-0025).
    if (sent) ctx.queryCache?.revoke(connectionKey(session.connection));
  }
}

// SPDX-License-Identifier: Apache-2.0
// Binds an approval to one exact request and to all that the person was shown (ADR-0023). A store that changed under the
// same request gives another preview, so another fingerprint, and a person is asked again.
import { type Connection, connectionKey } from '../commerce/connection.ts';
import type { WritePlan } from './types.ts';

/** JSON with sorted keys at every depth. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export async function fingerprint(tool: string, connection: Connection, plan: WritePlan): Promise<string> {
  const text = canonicalJson({
    tool,
    connection: [connection.name, connectionKey(connection), connection.url],
    request: [plan.operation.id, plan.operation.write, plan.params ?? {}, plan.scope, plan.body ?? null],
    shown: [plan.summary, plan.changes, plan.confirmations ?? [], plan.notes ?? []],
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// SPDX-License-Identifier: Apache-2.0
// `/config`: the configuration of the server as a file, out and in (ADR-0031). Owners only. An import is a dry run
// unless `apply`, and what is applied is the plan that was shown.
import { codeExtensions } from '../config-transfer/code.ts';
import { exportConfig } from '../config-transfer/export.ts';
import { ConfigFileError, parseConfigFile } from '../config-transfer/format.ts';
import { planImport } from '../config-transfer/import.ts';
import { ApiError, conflict } from './errors.ts';
import type { Req, Route } from './frame.ts';
import { ConfigImport, Empty } from './schemas.ts';

const refused = (error: unknown): unknown =>
  error instanceof ConfigFileError ? new ApiError(422, 'SAB_INPUT_INVALID', error.message) : error;

async function digestOf(parts: unknown): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return `sha256:${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const again = () =>
  conflict('The file or the server changed since the plan was shown.', 'Run the dry run again.');

async function importFile(q: Req): Promise<object> {
  const body = await q.body(ConfigImport);
  const doc = parseConfigFile(body.file);
  const state = await q.deps.storage.config.read();
  const code = codeExtensions(q.deps, state);
  const { plan, changes } = await planImport({
    deps: q.deps,
    doc,
    state,
    code,
    update: body.update,
    now: q.now,
    audit: q.audit,
    removedGrants: (pairs) => q.deps.storage.config.removedGrants(pairs),
  });
  // Everything the plan was made from: a change of any of it makes another digest.
  const digest = await digestOf([body.file, body.update, state.marks, plan]);
  if (!body.apply) return { plan: digest, ...plan, applied: false };
  q.requireRecent();
  if (body.plan !== digest) throw again();
  const needs = [
    ...(plan.switches.length > 0 && !body.allowSwitches
      ? ['It switches on (--allow-switches):', ...plan.switches.map((x) => `  ${x}`)]
      : []),
    ...(plan.wider.length > 0 && !body.allowWiderAccess
      ? ['It gives more access (--allow-wider-access):', ...plan.wider.map((x) => `  ${x}`)]
      : []),
  ];
  if (needs.length > 0)
    throw new ApiError(403, 'SAB_FORBIDDEN', 'Nothing was changed: the file gives more than there is now.', {
      hint: 'Read the plan, then add the flags it needs.',
      fields: { errors: needs },
    });
  // Reading and checking may have taken a while.
  await q.confirm();
  try {
    await q.deps.storage.config.apply(changes, state.marks, q.now);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'conflict') throw again();
    throw error;
  }
  return { plan: digest, ...plan, applied: true };
}

export function configRoutes(route: Route): void {
  route('POST', '/config/export', { action: 'config.export', ownerOnly: true }, async (q) => {
    await q.body(Empty);
    try {
      const state = await q.deps.storage.config.read();
      const result = await exportConfig(state, codeExtensions(q.deps, state), q.now);
      // Before anything leaves: no row, no file.
      await q.deps.storage.audit.append(q.audit());
      return { body: result };
    } catch (error) {
      throw refused(error);
    }
  });

  route('POST', '/config/import', { action: 'config.import', ownerOnly: true }, async (q) => {
    try {
      return { body: await importFile(q) };
    } catch (error) {
      throw refused(error);
    }
  });
}

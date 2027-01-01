// SPDX-License-Identifier: Apache-2.0
// What can be written (ADR-0023). A type of its own, so that nothing which reads a store can send one.
import type { z } from 'zod';
import { ErrorCode, SabError } from '../errors.ts';
import { DENIED_PATH_RE, type ManifestParam } from '../extensions/manifest.ts';
import type { Platform } from './connection.ts';
import { percentEncode } from './oauth.ts';
import { paramValue } from './request.ts';
import type { StoreWrite } from './session.ts';

export interface WriteOperation {
  readonly id: string;
  /** `POST /V1/orders/{id}/comments`. */
  readonly write: string;
  /** Exactly the parameters in the path. */
  readonly params?: Readonly<Record<string, ManifestParam>>;
  /** Refuses any body with a key that it does not declare. */
  readonly body: z.ZodType;
  /** Absent: on every platform. */
  readonly platforms?: readonly Platform[];
  /**
   * Some endpoints answer 200 and say in the body that they refused. The text of the store about it, or undefined when
   * all is well.
   */
  readonly refusal?: (answer: unknown) => string | undefined;
  /** The store saves it piece by piece, so an answer that says "refused" may come after a part was saved. */
  readonly inPieces?: true;
}

const WRITE_RE = /^(?:POST|PUT) (\/V[1-9]\/[A-Za-z0-9_-]+(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z]\w*\}))*)$/;

/** Throws when the module loads if it breaks a rule. */
export function defineWriteOperation(op: WriteOperation): WriteOperation {
  const path = WRITE_RE.exec(op.write)?.[1];
  if (path === undefined) throw new Error(`${op.id}: must be "POST /V1/name/..." or "PUT /V1/name/..."`);
  if (DENIED_PATH_RE.test(path)) throw new Error(`${op.id}: this path is not allowed`);
  const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  if (
    inPath.join() !==
    Object.keys(op.params ?? {})
      .sort()
      .join()
  )
    throw new Error(`${op.id}: params must list exactly the parameters in the path`);
  if (Object.values(op.params ?? {}).some((p) => 'use' in p || p.in !== undefined))
    throw new Error(`${op.id}: every parameter comes from the plan and goes into the path`);
  return Object.freeze({ ...op });
}

export interface WriteInput {
  readonly params?: Readonly<Record<string, string | number>>;
  readonly body: unknown;
  readonly scope: string;
}

/** The request of a plan. Throws when the plan holds anything the operation does not declare. */
export function writeRequest(op: WriteOperation, input: WriteInput): StoreWrite {
  const declared = op.params ?? {};
  const stray = Object.keys(input.params ?? {}).find((k) => !Object.hasOwn(declared, k));
  if (stray !== undefined) throw new Error(`${op.id}: parameter ${stray} is not declared`);
  const [method, template] = op.write.split(' ') as ['POST' | 'PUT', string];
  const path = template.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const value = String(paramValue(name, declared[name] as ManifestParam, input, { page: 1, limit: 1 }));
    // Encoding leaves dots, and `.` or `..` alone would be another address.
    if (value === '.' || value === '..')
      throw new SabError(
        ErrorCode.InputInvalid,
        `The value of ${name} is not valid: it may not be "${value}".`,
      );
    return percentEncode(value);
  });
  if (DENIED_PATH_RE.test(path)) throw new Error(`${op.id}: this path is not allowed`);
  const body = op.body.safeParse(input.body);
  if (!body.success)
    throw new Error(
      `${op.id}: the body is not as declared (${body.error.issues[0]?.path.map(String).join('.')})`,
    );
  return { method, path, body: input.body, scope: input.scope };
}

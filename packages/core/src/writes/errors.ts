// SPDX-License-Identifier: Apache-2.0
import { ErrorCode, SabError } from '../errors.ts';

export const writesOff = (name: string): SabError =>
  new SabError(ErrorCode.WritesOff, `Changes are switched off for the connection "${name}".`, {
    hint: 'The person who manages this server decides about it: see docs/guide/writes.md.',
  });

// SPDX-License-Identifier: Apache-2.0
import type { Operation } from '../extensions/manifest.ts';
import type { Platform } from './connection.ts';

/** Whether an operation exists on a platform at all (ADR-0022). */
export const onPlatform = (op: Operation, platform: Platform): boolean =>
  op.platforms === undefined || op.platforms.includes(platform);

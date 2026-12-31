// SPDX-License-Identifier: Apache-2.0
import type { Platform } from './connection.ts';

/** Whether an operation exists on a platform at all (ADR-0022). */
export const onPlatform = (op: { readonly platforms?: readonly Platform[] }, platform: Platform): boolean =>
  op.platforms === undefined || op.platforms.includes(platform);

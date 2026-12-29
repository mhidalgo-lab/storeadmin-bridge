// SPDX-License-Identifier: Apache-2.0
import type { ToolDefinition } from '../tool.ts';
import { whoami } from './whoami.ts';

/** Every built-in tool, in catalogue order. */
export const CORE_TOOLS: readonly ToolDefinition[] = Object.freeze([whoami]);

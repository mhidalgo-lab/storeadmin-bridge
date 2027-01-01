// SPDX-License-Identifier: Apache-2.0
// The tool and pack names that telemetry may hold (ADR-0029): those of the built-in packs. A tool of an extension is
// `extension`, because its name is text that an owner installed and could name a private project.
import { BUILT_IN_PACKS } from '../tools/index.ts';

export const EXTENSION_NAME = 'extension';

const PACKS: ReadonlySet<string> = new Set(BUILT_IN_PACKS.map((p) => p.id));
const TOOLS: ReadonlySet<string> = new Set(BUILT_IN_PACKS.flatMap((p) => p.tools.map((t) => t.name)));

export const telemetryTool = (name: string): string => (TOOLS.has(name) ? name : EXTENSION_NAME);
export const telemetryPack = (id: string): string => (PACKS.has(id) ? id : EXTENSION_NAME);

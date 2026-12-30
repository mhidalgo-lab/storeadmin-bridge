// SPDX-License-Identifier: Apache-2.0
// The size of the tool list a workspace could offer, which a client sends to its model on every turn (ADR-0016). A
// change that would take it over the limit is refused; one that makes a too large list smaller is not.
import { catalogueSize, MAX_CATALOGUE_CHARS } from '@storeadmin-bridge/core';
import type { WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import type { AppServices } from '../services.ts';
import { conflict } from './errors.ts';

export type Pinned = Pick<WorkspaceExtensionRecord, 'extensionId' | 'digest'>;

export async function catalogueChars(
  services: AppServices,
  packs: readonly string[],
  extensions: readonly Pinned[],
): Promise<number> {
  const registry = await services.registries.for(extensions);
  const on = { packs, extensions: extensions.map((e) => e.extensionId) };
  const tools = registry
    .packs()
    .filter((p) => registry.packOn(p.id, on))
    .flatMap((p) => p.tools);
  return catalogueSize(tools);
}

export interface PackSize {
  readonly id: string;
  readonly title: string;
  /** Titles of its tools. */
  readonly tools: readonly string[];
  readonly characters: number;
  readonly on: boolean;
}

/** Every built-in pack and every extension that is on, with what each adds to the list. */
export async function catalogueParts(
  services: AppServices,
  packs: readonly string[],
  extensions: readonly Pinned[],
): Promise<PackSize[]> {
  const registry = await services.registries.for(extensions);
  const on = { packs, extensions: extensions.map((e) => e.extensionId) };
  return registry.packs().map((p) => ({
    id: p.id,
    title: p.title,
    tools: p.tools.map((t) => t.title),
    characters: catalogueSize(p.tools),
    on: registry.packOn(p.id, on),
  }));
}

export function refuseOversize(before: number, after: number): void {
  if (after > MAX_CATALOGUE_CHARS && after > before)
    throw conflict(
      `The tools of this workspace would take ${after} characters of every conversation, and ${MAX_CATALOGUE_CHARS} is the most.`,
      'Switch off a pack or an extension first.',
    );
}

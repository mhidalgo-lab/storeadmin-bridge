// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const b2bAccess: readonly Access[] = [];

export const b2bPack: Pack = {
  id: 'b2b',
  title: 'Companies, shared catalogs and quotes',
  byDefault: false,
  tools: [],
};

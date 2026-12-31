// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const inventoryAccess: readonly Access[] = [];

export const inventoryPack: Pack = {
  id: 'inventory',
  title: 'Sources, stocks and low stock',
  byDefault: false,
  tools: [],
};

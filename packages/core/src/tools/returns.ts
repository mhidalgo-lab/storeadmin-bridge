// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const returnsAccess: readonly Access[] = [];

export const returnsPack: Pack = {
  id: 'returns',
  title: 'Returns of Adobe Commerce',
  byDefault: false,
  tools: [],
};

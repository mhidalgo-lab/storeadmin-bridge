// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const contentAccess: readonly Access[] = [];

export const contentPack: Pack = {
  id: 'content',
  title: 'CMS pages and blocks',
  byDefault: false,
  tools: [],
};

// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const reportsAccess: readonly Access[] = [];

export const reportsPack: Pack = {
  id: 'reports',
  title: 'Reports over many records',
  byDefault: false,
  tools: [],
};

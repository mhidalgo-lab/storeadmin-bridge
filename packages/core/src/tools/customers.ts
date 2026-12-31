// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const customersAccess: readonly Access[] = [];

export const customersPack: Pack = {
  id: 'customers',
  title: 'Customers and customer groups',
  byDefault: false,
  tools: [],
};

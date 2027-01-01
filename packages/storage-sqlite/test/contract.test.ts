// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeStorageContract, type StorageHandle } from '../../storage/test/contract.ts';
import { describeIdentityContract } from '../../storage/test/identity-contract.ts';
import { describeOAuthContract } from '../../storage/test/oauth-contract.ts';
import { describePendingWritesContract } from '../../storage/test/pending-writes-contract.ts';
import { describePersonalContract } from '../../storage/test/personal-contract.ts';
import { describeQuotaContract } from '../../storage/test/quotas-contract.ts';
import { openSqliteStorage } from '../src/index.ts';

const memory = async (): Promise<StorageHandle> => ({ storage: openSqliteStorage(':memory:') });
const file = async (): Promise<StorageHandle> => {
  const dir = mkdtempSync(join(tmpdir(), 'sab-storage-'));
  return {
    storage: openSqliteStorage(join(dir, 'team.db')),
    cleanup: async () => rmSync(dir, { recursive: true, force: true }),
  };
};

for (const [name, make] of [
  ['sqlite in memory', memory],
  ['sqlite file', file],
] as const) {
  describeStorageContract(name, make);
  describeIdentityContract(name, make);
  describePersonalContract(name, make);
  describeOAuthContract(name, make);
  describePendingWritesContract(name, make);
  describeQuotaContract(name, make);
}

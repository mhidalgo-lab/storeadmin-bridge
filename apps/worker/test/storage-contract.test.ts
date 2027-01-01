// SPDX-License-Identifier: Apache-2.0
import { openD1Driver, openD1Storage } from '@storeadmin-bridge/storage-d1';
import { describeStorageContract } from '../../../packages/storage/test/contract.ts';
import { describeIdentityContract } from '../../../packages/storage/test/identity-contract.ts';
import { describeOAuthContract } from '../../../packages/storage/test/oauth-contract.ts';
import { describePendingWritesContract } from '../../../packages/storage/test/pending-writes-contract.ts';
import { describePersonalContract } from '../../../packages/storage/test/personal-contract.ts';
import { describeQuotaContract } from '../../../packages/storage/test/quotas-contract.ts';
import { describeUpgradeContract } from '../../../packages/storage/test/upgrade-contract.ts';
import { emptyD1 } from './d1-shim.ts';

const make = async () => ({ storage: openD1Storage(await emptyD1()) });

describeStorageContract('d1 under workerd', make);
describeIdentityContract('d1 under workerd', make);
describePersonalContract('d1 under workerd', make);
describeOAuthContract('d1 under workerd', make);
describePendingWritesContract('d1 under workerd', make);
describeQuotaContract('d1 under workerd', make);
describeUpgradeContract('d1 under workerd', async () => openD1Driver(await emptyD1()));

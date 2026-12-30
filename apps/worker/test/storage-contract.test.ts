// SPDX-License-Identifier: Apache-2.0
import { openD1Storage } from '@storeadmin-bridge/storage-d1';
import { describeStorageContract } from '../../../packages/storage/test/contract.ts';
import { emptyD1 } from './d1-shim.ts';

describeStorageContract('d1 under workerd', async () => ({ storage: openD1Storage(await emptyD1()) }));

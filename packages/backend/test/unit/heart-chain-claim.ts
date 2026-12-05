/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { ChatE2eeService } from '@/core/ChatE2eeService.js';

function service(query: () => Promise<unknown>): ChatE2eeService {
	return new ChatE2eeService({ query } as never, {} as never, {} as never, {} as never);
}

describe('heart-chain one-time prekey claim', () => {
	test('unwraps the rows TypeORM returns from DELETE ... RETURNING', async () => {
		const claimed = await service(async () => [[{ preKeyId: 4, publicKey: 'abc' }], 1]).claim('user', [1]);
		expect(claimed).toEqual([{
			deviceId: 1,
			oneTimePreKey: { id: 4, publicKey: 'abc' },
		}]);
	});

	test('keeps a missing prekey null instead of an empty object', async () => {
		const claimed = await service(async () => [[], 0]).claim('user', [1]);
		expect(claimed).toEqual([{ deviceId: 1, oneTimePreKey: null }]);
	});

	test('accepts a driver that already returns the row array', async () => {
		const claimed = await service(async () => [{ preKeyId: 2, publicKey: 'k' }]).claim('user', [1]);
		expect(claimed).toEqual([{
			deviceId: 1,
			oneTimePreKey: { id: 2, publicKey: 'k' },
		}]);
	});
});

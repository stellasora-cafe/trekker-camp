/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

export async function ensureHeartlinkUnlocked(userId: string): Promise<boolean> {
	const unlocked = () => heartlinkRuntime.state.status === 'unlocked';
	if (unlocked()) return true;
	await heartlinkRuntime.unlock(userId).catch(() => {});
	if (unlocked()) return true;
	const hasCloud = await misskeyApi('heartlink/directory/get', { userId }).then(() => true, () => false);
	return new Promise<boolean>(resolve => {
		const modal = os.popupAsyncWithDialog(import('@/components/HeartlinkPinModal.vue').then(x => x.default), {
			mode: hasCloud && !heartlinkRuntime.state.hasPendingOnboarding ? 'unlock' : 'setup',
		}, {
			done: () => resolve(true),
			canceled: () => resolve(false),
			closed: () => {
				void modal.then(({ dispose }) => dispose());
				resolve(unlocked());
			},
		});
		void modal.catch(() => resolve(false));
	});
}

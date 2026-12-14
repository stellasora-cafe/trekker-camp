/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, watch } from 'vue';
import { $i } from '@/i.js';
import { updateCurrentAccount } from '@/accounts.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { useMkSelect } from '@/composables/use-mkselect.js';

export function useChatScope() {
	const { model: chatScope, def: chatScopeDef } = useMkSelect({
		items: [
			{ label: i18n.ts._chat._chatAllowedUsers.everyone, value: 'everyone' },
			{ label: i18n.ts._chat._chatAllowedUsers.followers, value: 'followers' },
			{ label: i18n.ts._chat._chatAllowedUsers.following, value: 'following' },
			{ label: i18n.ts._chat._chatAllowedUsers.mutual, value: 'mutual' },
			{ label: i18n.ts._chat._chatAllowedUsers.none, value: 'none' },
		],
		initialValue: $i?.chatScope ?? 'everyone',
	});
	const savingChatScope = ref(false);

	watch(() => $i?.chatScope, value => {
		if (value && !savingChatScope.value) chatScope.value = value;
	});

	async function saveChatScope() {
		if (!$i || savingChatScope.value) return;
		savingChatScope.value = true;
		try {
			const account = await misskeyApi('i/update', { chatScope: chatScope.value });
			updateCurrentAccount({ chatScope: account.chatScope });
		} catch {
			os.alert({ type: 'error', text: i18n.ts.somethingHappened });
		} finally {
			chatScope.value = $i.chatScope;
			savingChatScope.value = false;
		}
	}

	return { chatScope, chatScopeDef, savingChatScope, saveChatScope };
}

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { common } from './common.js';
import { emojiPicker } from '@/utility/emoji-picker.js';

export async function subBoot(stylesReady: Promise<unknown>) {
	await common(() => import('@/ui/minimum.vue').then(x => x.default), stylesReady);

	emojiPicker.init();
}

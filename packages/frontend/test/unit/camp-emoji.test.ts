/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { getCampEmojiAssetPath } from '@@/js/emoji-name.js';

const origin = 'https://camp.example';
const path = '/client-assets/camp/emojis/stella-sora/stella_sora_1';

test('serves bundled camp emoji directly from the current origin', () => {
	expect(getCampEmojiAssetPath(`${origin}${path}.png`, 'stella_sora_1', origin)).toBe(`${path}.png`);
	expect(getCampEmojiAssetPath(`${path}.gif`, 'stella_sora_1', origin)).toBe(`${path}.gif`);
});

test('keeps remote, unrelated and mismatched emoji on the usual image path', () => {
	expect(getCampEmojiAssetPath(`https://remote.example${path}.png`, 'stella_sora_1', origin)).toBeNull();
	expect(getCampEmojiAssetPath(`${path}.svg`, 'stella_sora_1', origin)).toBeNull();
	expect(getCampEmojiAssetPath(`${path}.png`, 'stella_sora_2', origin)).toBeNull();
	expect(getCampEmojiAssetPath('/files/emoji.png', 'stella_sora_1', origin)).toBeNull();
});

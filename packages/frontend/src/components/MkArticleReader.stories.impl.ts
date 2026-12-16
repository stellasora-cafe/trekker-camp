/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { StoryObj } from '@storybook/vue3';
import { note, galleryPost } from '../../.storybook/fakes.js';
import MkArticleReader from './MkArticleReader.vue';

const cover = galleryPost().files[0];

export const Default = {
	render: args => ({
		components: { MkArticleReader },
		setup: () => ({ args }),
		template: '<MkArticleReader v-bind="args"/>',
	}),
	args: {
		note: {
			...note(),
			text: '沿着旧路标，从营地出发。',
			files: [cover],
			fileIds: [cover.id],
			article: { title: '旅人的第一份探索笔记', coverId: cover.id, length: 24, body: '$[x3 从营地出发]\n沿着**旧路标**前进。\n• 整理行囊\n• 记录路线' },
		},
	},
} satisfies StoryObj<typeof MkArticleReader>;

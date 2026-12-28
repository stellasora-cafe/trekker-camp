/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { StoryObj } from '@storybook/vue3';
import { HttpResponse, http } from 'msw';
import { onUnmounted } from 'vue';
import MkGameProfilePreview from './MkGameProfilePreview.vue';
import { instance } from '@/instance.js';

const cardId = 'a'.repeat(32);

export const Default = {
	render: args => ({
		components: { MkGameProfilePreview },
		setup() {
			const previous = instance.enableUrlPreview;
			instance.enableUrlPreview = true;
			onUnmounted(() => { instance.enableUrlPreview = previous; });
			return { args };
		},
		template: '<div style="max-width: 290px"><MkGameProfilePreview v-bind="args"/></div>',
	}),
	args: {
		link: { userId: 'demo', cardId, path: '/game-profile/demo/' + cardId },
	},
	parameters: {
		msw: {
			handlers: [
				http.post('/api/game-profiles/show', () => HttpResponse.json({ profiles: [{
					id: cardId, active: true, primary: true, region: 'cn',
					profile: { nickname: '旅人', level: 75, appellation: '追星者', signature: '今天一起去爬塔吧。' },
				}] })),
			],
		},
	},
} satisfies StoryObj<typeof MkGameProfilePreview>;

export const Unavailable = {
	...Default,
	parameters: {
		msw: { handlers: [http.post('/api/game-profiles/show', () => HttpResponse.json({ profiles: [] }))] },
	},
} satisfies StoryObj<typeof MkGameProfilePreview>;

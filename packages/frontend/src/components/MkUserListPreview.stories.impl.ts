/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { StoryObj } from '@storybook/vue3';
import MkUserListPreview from './MkUserListPreview.vue';

export const Default = {
	render(args) {
		return {
			components: { MkUserListPreview },
			setup() {
				return { args };
			},
			template: '<MkUserListPreview v-bind="args"/>',
		};
	},
	args: {
		list: { id: 'example', createdAt: '2026-01-01T00:00:00.000Z', name: '旅人', isPublic: true },
		to: '/my/lists/example',
	},
} satisfies StoryObj<typeof MkUserListPreview>;

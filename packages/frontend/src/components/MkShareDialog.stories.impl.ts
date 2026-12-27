/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { StoryObj } from '@storybook/vue3';
import MkShareDialog from './MkShareDialog.vue';

export const Default = {
	args: {
		target: { kind: 'link', title: 'Trekker Camp', url: 'https://camp.stellasora.cafe/' },
	},
	parameters: { layout: 'padded' },
} satisfies StoryObj<typeof MkShareDialog>;

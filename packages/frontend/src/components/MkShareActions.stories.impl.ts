/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { StoryObj } from '@storybook/vue3';
import MkShareActions from './MkShareActions.vue';

export const Default = {
	args: {
		data: { title: 'Trekker Camp', url: 'https://camp.stellasora.cafe/' },
		verifiedImage: async () => new Blob(),
	},
	parameters: { layout: 'padded' },
} satisfies StoryObj<typeof MkShareActions>;

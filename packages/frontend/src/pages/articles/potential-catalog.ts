/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, shallowRef } from 'vue';
import { lang } from '@@/js/config.js';
import type { PotentialCard } from './potential.js';

export const potentialAssets = '/client-assets/camp/potentials/v1/';
const catalog = shallowRef<Map<number, PotentialCard> | null>(null);
const failed = ref(false);
let loading = false;

async function load() {
	if (loading || catalog.value) return;
	loading = true;
	failed.value = false;
	try {
		const response = await window.fetch(potentialAssets + lang + '.json');
		if (!response.ok) throw new Error('Missing potential cards');
		const cards: PotentialCard[] = await response.json();
		catalog.value = new Map(cards.map(card => [card.id, card]));
	} catch {
		failed.value = true;
	} finally {
		loading = false;
	}
}

export function usePotentialCatalog() {
	if (!failed.value) void load();
	return { catalog, failed, retry: load };
}

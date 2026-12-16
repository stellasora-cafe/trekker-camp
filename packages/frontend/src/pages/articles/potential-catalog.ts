/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, shallowRef, watch } from 'vue';
import { lang } from '@@/js/config.js';
import { i18n } from '@/i18n.js';
import type { PotentialCard, PotentialRef } from './potential.js';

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

export function levelLabel({ level, levelText }: Pick<PotentialRef, 'level' | 'levelText'>) {
	if (levelText != null) return levelText;
	if (level == null) return '';
	return level ? i18n.tsx._potential.level({ n: level }) : i18n.ts._potential.core;
}

export function potentialFrame(card: PotentialRef, entry?: PotentialCard) {
	const frame = entry?.frame ?? (card.id === 'rainbow' ? 5 : 4);
	return 'url(' + potentialAssets + 'rare_vestige_card_' + frame + '.png)';
}

function lookup(id: PotentialRef['id']) {
	return typeof id === 'number' ? catalog.value?.get(id) : undefined;
}

export function usePotentialCatalog(needed = () => true) {
	watch(needed, value => {
		if (value && !failed.value) void load();
	}, { immediate: true });
	return { catalog, lookup, failed, retry: load };
}

<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section :class="$style.container">
	<div :class="$style.tabs">
		<span v-if="card.stats && !card.stats.pools.length">{{ t.field.stats }} · {{ i18n.tsx._gameProfile.pullCount({ count: card.stats.total }) }}</span>
		<button v-for="key in tabs" :key="key" class="_button" :aria-expanded="active === key" @click="active = active === key ? undefined : key">{{ t.field[key] }}<b v-if="key === 'stats' && card.stats"> {{ i18n.tsx._gameProfile.pullCount({ count: card.stats.total }) }}</b> <i class="ti ti-chevron-down"></i></button>
	</div>
	<template v-if="active">
		<p v-if="error" role="alert">{{ t.failed }} <button class="_textButton" @click="reload++">{{ i18n.ts.retry }}</button></p>
		<p v-else-if="!detail" role="status">{{ i18n.ts.loading }}</p>
		<template v-else>
			<div v-if="active === 'stats' && detail.stats" :class="$style.list">
				<div v-for="pool in detail.stats.pools" :key="pool.category">
					<span>{{ i18n.tsx._gameProfile.pool({ id: pool.category }) }}</span>
					<b>{{ i18n.tsx._gameProfile.pullCount({ count: pool.count }) }}</b>
				</div>
			</div>
			<div v-else-if="active === 'history' && history.length" :class="$style.list">
				<div v-for="(entry, i) in history.slice(0, limit)" :key="i" :class="$style.pull">
					<div>
						<b>{{ art.banners?.[entry.gid] || i18n.tsx._gameProfile.poolFallback({ id: entry.gid }) }}</b>
						<small>{{ new Date(entry.time * 1000).toLocaleString() }}</small>
					</div>
					<ol>
						<li v-for="(id, index) in entry.ids" :key="index" :class="{ [$style.rare]: art.items?.[id]?.rarity === 5 }">{{ art.items?.[id]?.name || '#' + id }}</li>
					</ol>
				</div>
				<button v-if="history.length > limit" class="_textButton" @click="limit += 20">{{ i18n.ts.showMore }}</button>
			</div>
			<div v-else-if="active === 'ranking' && detail.ranking?.length" :class="$style.list">
				<div v-for="(entry, i) in detail.ranking" :key="entry.id">
					<small>{{ i + 1 }}</small><span>{{ entry.name }}</span><b>Lv.{{ entry.level }}</b>
				</div>
			</div>
			<div v-else-if="active === 'affinity' && detail.affinity?.length" :class="$style.list">
				<div v-for="entry in detail.affinity" :key="entry.id">
					<span>{{ entry.name }} <i v-if="entry.favorite" :title="t.favorite" class="ti ti-heart-filled"></i></span>
					<b>Lv.{{ entry.level }}</b>
					<small v-if="entry.need > 0">{{ t.experience }} {{ entry.exp }}/{{ entry.need }}</small>
				</div>
			</div>
			<p v-else>{{ i18n.ts.nothing }}</p>
		</template>
	</template>
</section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import type { Artwork, Card } from './game-profile.js';
import { i18n } from '@/i18n.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const props = defineProps<{ userId: string; card: Card; art: Artwork; audience?: 'public' | 'followers' }>();
const t = i18n.ts._gameProfile;
type Tab = 'stats' | 'history' | 'ranking' | 'affinity';
const tabs = computed<Tab[]>(() => [...(props.card.stats?.pools.length ? ['stats' as const] : []), ...props.card.available ?? []]);
const active = ref<Tab>();
const error = ref(false);
const limit = ref(20);
const detail = shallowRef<Card>();
const reload = ref(0);
const history = computed(() => (detail.value?.history ?? []).slice().sort((a, b) => b.time - a.time));

watch([active, reload, () => props.card, () => props.audience], async ([key], _, onCleanup) => {
	limit.value = 20;
	error.value = false;
	detail.value = undefined;
	if (!key) return;
	if (key === 'stats') {
		detail.value = props.card;
		return;
	}
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	try {
		const { profiles } = await misskeyApi('game-profiles/show', {
			userId: props.userId, cardId: props.card.id, audience: props.audience,
		}, undefined, controller.signal);
		if (controller.signal.aborted) return;
		detail.value = profiles.find(c => c.id === props.card.id);
		error.value = !detail.value;
	} catch {
		if (!controller.signal.aborted) error.value = true;
	}
});
</script>

<style lang="scss" module>
.container {
	font-size: .87em;
}

.tabs {
	display: flex;
	gap: 2px clamp(10px, 3cqi, 20px);
	flex-wrap: wrap;
	align-items: center;
	padding-block: 4px;
	border-block: .5px solid var(--MI_THEME-divider);

	button {
		padding: 7px 0;
		font-weight: 500;
		b { margin-inline-start: .4em; color: var(--MI_THEME-accent); }
		i { font-size: .9em; }

		&:hover, &[aria-expanded=true] {
			color: var(--MI_THEME-accent);
		}

		&[aria-expanded=true] i {
			transform: rotate(180deg);
		}
	}
}

@container (max-width: 400px) {
	.tabs:has(> button:nth-child(4)) {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		button { text-align: start; }
	}
}

.list {
	overflow: auto;
	max-height: min(55vh, 440px);
	overscroll-behavior: contain;
	margin-top: var(--MI-marginHalf);
	font-variant-numeric: tabular-nums;

	> div {
		padding: 10px 2px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		border-block-start: 1px solid var(--MI_THEME-divider);

		span {
			flex: 1;
			overflow-wrap: anywhere;
		}
	}

	small { opacity: .85; }
}

.pull {
	> div {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		flex-basis: 100%;
		justify-content: space-between;
	}

	ol {
		display: flex;
		flex-wrap: wrap;
		list-style: none;
		margin: 0;
		padding: 0;
		gap: 4px;
	}

	li {
		background: var(--MI_THEME-buttonBg);
		border-radius: 5px;
		padding: 4px 8px;
		font-size: .94em;

		&.rare {
			background: var(--MI_THEME-infoWarnBg);
			color: var(--MI_THEME-infoWarnFg);
		}
	}
}
</style>

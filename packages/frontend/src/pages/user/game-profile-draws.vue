<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section v-if="pool && view" :class="$style.draws" :aria-label="t.pulls">
	<div :class="$style.pools" role="group" :aria-label="d.poolSelect">
		<button v-for="item in pools" :key="item.key" class="_button" :aria-pressed="pool.key === item.key" @click="selected = item.key">{{ item.name }}</button>
	</div>
	<div v-if="card.stats" :class="$style.summary">
		<div :class="$style.heading"><i class="ti ti-sparkles" aria-hidden="true"></i> {{ pool.name }}</div>
		<div :class="$style.metrics">
			<span>{{ d.allPulls }}<b>{{ pool.total }}</b></span>
			<span>5★<b>{{ pool.hits[5].length }}</b></span>
			<span>{{ d.average }}<b>{{ pool.average ?? '—' }}</b></span>
		</div>
		<div v-if="pool.latest" :class="$style.latest">
			<span :class="$style.face">
				<img v-if="available(pool.latest)" :src="pool.latest.image" alt="" @error="missing.add(pool.latest.image!)"/>
				<b v-else>{{ monogram(pool.latest.name) }}</b>
			</span>
			<small>{{ d.latest }}</small>
			<b>{{ pool.latest.name }}</b>
		</div>
		<div v-if="pool.limited && pool.results.unknown < pool.hits[5].length" :class="$style.results">
			<span>{{ d.featured }} <b>{{ pool.results.featured }}</b></span>
			<span v-if="pool.results.secondary">{{ d.secondary }} <b>{{ pool.results.secondary }}</b></span>
			<span>{{ d.off }} <b>{{ pool.results.off }}</b></span>
			<span v-if="pool.results.unknown">{{ d.unknown }} <b>{{ pool.results.unknown }}</b></span>
		</div>
	</div>
	<p v-if="pool.unknown">{{ d.unknownNote }}</p>
	<p v-if="!card.region && pool.limited">{{ d.missingRegion }}</p>
	<div :class="$style.controls" role="group" :aria-label="d.rarity">
		<button v-for="star in starOptions" :key="star" class="_button" :aria-pressed="stars === star" @click="stars = star">
			<i :class="star === 5 ? $style.five : $style.four" aria-hidden="true"></i>{{ star }}★ <b>{{ pool.hits[star].length }}</b>
		</button>
		<small><i :class="$style.three" aria-hidden="true"></i>{{ d.onlyCount }}</small>
		<button v-if="canSave" class="_button" :class="$style.share" :aria-expanded="sharing" @click="sharing = !sharing">
			<i class="ti ti-photo-down" aria-hidden="true"></i>{{ sharing ? i18n.ts.close : d.makeImage }}
		</button>
	</div>
	<DrawShare v-if="canSave && sharing" :key="pool.key + '/' + stars" :view="view" :verify="verify" @reload="emit('reload')"/>
	<template v-else>
		<details v-if="view.tiles.length" :class="$style.album" open>
			<summary>{{ d.album }} · {{ view.tiles.length }}</summary>
			<ul>
				<li v-for="item in view.tiles.slice(0, tileLimit)" :key="item.id" :title="item.name">
					<span :class="[$style.face, { [$style.gold]: stars === 4 }]">
						<img v-if="available(item)" :src="item.image" alt="" loading="lazy" @error="missing.add(item.image!)"/>
						<b v-else>{{ monogram(item.name) }}</b>
						<small>×{{ item.count }}</small>
					</span>
					<span>{{ item.name }}</span>
				</li>
			</ul>
			<button v-if="view.tiles.length > tileLimit" class="_textButton" @click="tileLimit += 24">{{ i18n.ts.showMore }}</button>
		</details>
		<div :class="$style.title">
			<b>{{ d.intervals }} · {{ stars }}★</b>
			<small>{{ d.scale }} {{ pulls(view.scale) }}</small>
		</div>
		<div v-if="stars === 5 && (pool.limited || pool.key === 2 || pool.key === 4)" :class="[$style.row, $style.pending]">
			<i class="ti ti-hourglass" aria-hidden="true"></i>
			<div>
				<span>{{ d.pity }} · {{ pool.limited ? d.sinceUp : d.sinceFive }}</span>
				<div :class="$style.track" aria-hidden="true"><div v-if="pool.pity != null" :style="{ width: pool.pity / view.scale * 100 + '%' }"></div></div>
			</div>
			<b>{{ pool.pity != null ? pulls(pool.pity) : d.unknown }}</b>
		</div>
		<ol v-if="view.rows.length" :class="$style.rows">
			<li v-for="hit in view.rows.slice(0, limit)" :key="hit.position" :class="$style.row">
				<span :class="[$style.face, { [$style.gold]: stars === 4 }]">
					<img v-if="available(hit)" :src="hit.image" alt="" loading="lazy" @error="missing.add(hit.image!)"/>
					<b v-else>{{ monogram(hit.name) }}</b>
				</span>
				<div>
					<div :class="$style.name">
						<b>{{ hit.name }}</b>
						<small v-if="hit.result" :class="{ [$style.off]: hit.result === 'off' }">{{ d[hit.result] }}</small>
					</div>
					<div :class="$style.track" aria-hidden="true"><div v-if="hit.interval" :class="stars === 5 ? $style.five : $style.four" :style="{ width: hit.interval / view.scale * 100 + '%' }"></div></div>
					<small>{{ hit.banner }} · {{ date(hit.time) }}<template v-if="hit.ambiguous"> · {{ d.ambiguous }}</template></small>
				</div>
				<b>{{ hit.interval ? pulls(hit.interval) : d.unknown }}<small v-if="hit.first">{{ d.fromStart }}</small></b>
			</li>
		</ol>
		<p v-else role="status">{{ d.noHits }}</p>
		<button v-if="view.rows.length > limit" class="_textButton" @click="limit += 20">{{ i18n.ts.showMore }}</button>
		<p>{{ d.note }}</p>
	</template>
</section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, reactive, ref, watch } from 'vue';
import { drawPools, drawView, monogram } from './game-profile-draws.js';
import type { Stars } from './game-profile-draws.js';
import type { Artwork, Card } from './game-profile.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const DrawShare = defineAsyncComponent(() => import('./game-profile-draw-share.vue'));
const props = defineProps<{ card: Card; art: Artwork; userId: string }>();
const emit = defineEmits<{ reload: [] }>();
const t = i18n.ts._gameProfile;
const d = t.draws;
const starOptions = [5, 4] as const;
const selected = ref<number>();
const stars = ref<Stars>(5);
const limit = ref(20);
const tileLimit = ref(24);
const sharing = ref(false);
const missing = reactive(new Set<string>());
const pools = computed(() => drawPools(props.card, props.art));
const pool = computed(() => pools.value.find(item => item.key === selected.value) ?? pools.value[0]);
const view = computed(() => pool.value && drawView(pool.value, stars.value));
const canSave = computed(() => $i?.id === props.userId && props.card.active && props.card.revision != null && props.card.stats != null);
const available = (item: { image?: string }) => item.image && !missing.has(item.image);
const pulls = (count: number) => i18n.tsx._gameProfile.pullCount({ count });
const date = (time: number) => time <= 8640000000000 ? new Date(time * 1000).toLocaleString() : d.unknown;

watch(view, () => {
	limit.value = 20;
	tileLimit.value = 24;
});

async function verify() {
	if (!canSave.value) return false;
	const { card, userId } = props;
	const { profiles } = await misskeyApi('game-profiles/show', { userId, cardId: card.id }, undefined, undefined, 'network-only');
	const current = profiles.find(c => c.id === card.id);
	return canSave.value && current?.active === true && current.revision === card.revision && current.region === card.region &&
		current.stats != null && JSON.stringify(current.history) === JSON.stringify(card.history);
}
</script>

<style lang="scss" module>
.draws {
	--draw-ink: var(--MI_THEME-fg);
	--draw-surface: var(--MI_THEME-panel);
	--draw-sky: oklch(76% .13 191);
	--draw-violet: oklch(60% .15 284);
	--draw-wash: color-mix(in srgb, var(--draw-sky) 10%, var(--draw-surface));
	--draw-rainbow: linear-gradient(110deg, oklch(81% .13 348), oklch(76% .14 297) 30%, oklch(76% .12 247) 62%, oklch(84% .14 181));
	--draw-gold: linear-gradient(105deg, oklch(77% .15 65), oklch(91% .14 94));
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 14px;
	margin-top: 12px;
	font-variant-numeric: tabular-nums;
	overflow-wrap: anywhere;

	button:focus-visible, summary:focus-visible {
		outline: 2px solid var(--MI_THEME-accent);
		outline-offset: 2px;
	}

	p { margin: 0; font-size: .94em; line-height: 1.65; }
}

.pools, .controls, .title, .results, .heading, .name {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 6px;
}

.pools, .controls {
	button, > small {
		display: inline-flex;
		gap: 6px;
		align-items: center;
		padding: 0 10px;
		min-height: 36px;
		border-radius: var(--MI-radius);
		font-weight: 600;
	}

	button {
		background: var(--MI_THEME-buttonBg);
		&:hover { background: var(--MI_THEME-buttonHoverBg); }
		&[aria-pressed=true] {
			background: var(--draw-wash);
			box-shadow: inset 0 -3px var(--draw-sky);
			font-weight: 800;
		}
	}
}

.summary {
	position: relative;
	isolation: isolate;
	border-radius: var(--MI-radius);
	display: grid;
	grid-template-columns: minmax(0, 1fr) 22%;
	gap: 14px 8px;
	padding: clamp(12px, 3cqi, 22px);
	overflow: hidden;
	background: linear-gradient(115deg, var(--draw-wash) 40%, color-mix(in srgb, var(--draw-violet) 12%, var(--draw-surface)));

	&::before, &::after {
		content: '';
		position: absolute;
		z-index: -1;
	}

	&::before { inset: 0 0 auto; height: 4px; background: var(--draw-rainbow); }
	&::after {
		width: 170px;
		height: 170px;
		top: -26px;
		right: -25px;
		transform: rotate(34deg);
		border: 1px solid var(--draw-sky);
		box-shadow: 0 0 0 12px var(--draw-wash), 0 0 0 13px var(--draw-sky);
		opacity: .24;
	}
}

.heading {
	font-weight: 800;
	font-size: 1.16em;
	i { color: var(--draw-sky); }
}

.metrics {
	display: flex;
	gap: 12px;
	grid-column: 1;
	justify-content: space-between;
	max-width: 360px;
	font-size: .94em;
	b {
		display: block;
		margin-top: 3px;
		font-size: clamp(1.4em, 5cqi, 2.2em);
		line-height: 1.18;
		letter-spacing: -.035em;
	}
}

.results {
	grid-column: 1;
	gap: 4px 14px;
	font-size: .95em;
	b { margin-inline-start: 3px; }
}

.face {
	display: grid;
	flex: none;
	place-items: center;
	aspect-ratio: 1;
	border-radius: 28% 28% 8% 28%;
	padding: 3px;
	box-sizing: border-box;
	background: var(--draw-rainbow);
	position: relative;
	overflow: hidden;

	&.gold { background: var(--draw-gold); }

	img, > b {
		display: grid;
		place-items: center;
		border-radius: inherit;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
		aspect-ratio: 1;
		object-fit: cover;
		object-position: center 24%;
		background: linear-gradient(140deg, var(--draw-surface) 38%, var(--draw-wash));
		font-size: 1.45em;
	}

	> small {
		position: absolute;
		right: 0;
		bottom: 0;
		padding: 2px 5px;
		border-top-left-radius: 8px;
		background: var(--draw-ink);
		color: var(--draw-surface);
		font-weight: bold;
	}
}

.latest {
	grid-area: 1 / 2 / 4 / 3;
	align-self: center;
	display: grid;
	gap: 3px;
	justify-items: center;
	text-align: center;

	.face { width: min(100%, 68px); border-radius: 50%; }
}

.controls {
	.five, .four, .three {
		width: .82em;
		height: .82em;
		display: inline-block;
		border-radius: 2px;
		transform: rotate(45deg);
	}

	> small { padding-inline: 4px; }
	.share { margin-inline-start: auto; border: 1px solid var(--MI_THEME-divider); }
}

.five { background: var(--draw-rainbow); }
.four { background: var(--draw-gold); }
.three { background: oklch(71% .14 243); }

.album {
	summary { cursor: pointer; font-weight: bold; }
	ul {
		list-style: none;
		padding: 0;
		margin: 10px 0 0;
		display: grid;
		gap: 8px;
		grid-template-columns: repeat(auto-fill, minmax(60px, 1fr));
	}
	li { min-width: 0; }
	li > span:last-child {
		display: block;
		text-align: center;
		margin-top: 4px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		font-size: .88em;
	}
}

.title {
	justify-content: space-between;
	margin-top: 4px;
	font-size: 1.06em;
}

.rows {
	list-style: none;
	padding: 0;
	margin: -8px 0 0;
}

.row {
	display: grid;
	grid-template-columns: 48px minmax(0, 1fr) 5em;
	align-items: center;
	gap: 12px;
	padding-block: 11px;

	+ .row { border-block-start: solid 1px var(--MI_THEME-divider); }

	> b {
		font-size: 1.2em;
		padding-inline-end: 4px;
		text-align: end;
		small { display: block; font-weight: 400; font-size: .72em; }
	}

	> div > small { font-size: .91em; opacity: .92; }
}

.pending {
	background: var(--draw-wash);
	border-radius: var(--MI-radius);
	padding-inline-start: 10px;
	grid-template-columns: 38px minmax(0, 1fr) 5em;
	> i { text-align: center; font-size: 1.65em; }
	.track > div { background: var(--draw-sky); }
}

.name {
	small {
		font-weight: bold;
		border-radius: 5px;
		padding: 2px 6px;
		background: var(--draw-wash);
		&.off { background: var(--MI_THEME-infoWarnBg); color: var(--MI_THEME-infoWarnFg); }
	}
}

.track {
	height: 13px;
	margin: 5px 0;
	background: var(--MI_THEME-buttonBg);
	border-radius: 5px;
	overflow: hidden;

	> div {
		height: 100%;
		border-radius: inherit;
		&::after {
			content: '';
			display: block;
			height: 100%;
			background: repeating-linear-gradient(120deg, transparent 0 12px, color-mix(in srgb, var(--draw-surface) 16%, transparent) 12px 20px);
		}
	}
}

@container (max-width: 410px) {
	.metrics { grid-column: 1 / -1; grid-row: 2; max-width: none; gap: 6px; }
	.results { grid-column: 1 / -1; }
	.latest {
		grid-area: 1 / 2;
		.face { width: 42px; }
		small { font-size: .8em; }
	}
	.summary { grid-template-columns: minmax(0, 1fr) 29%; gap: 10px 4px; }
	.row { grid-template-columns: 38px minmax(0, 1fr) 5em; gap: 8px; }
	.row > b { font-size: 1.05em; }
	.pending { grid-template-columns: 28px minmax(0, 1fr) 5em; }
	.controls button, .pools button { padding-inline: 8px; min-height: 40px; }
}
</style>

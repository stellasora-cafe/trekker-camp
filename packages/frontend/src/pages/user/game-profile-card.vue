<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<article class="_selectable" :class="$style.card">
	<div v-if="hasIdentity || view.titles.length || view.signature || view.showCard" :class="$style.player">
		<img v-if="available(view.showCard)" :class="$style.scene" alt="" :src="view.showCard" @error="missing.add(view.showCard!)"/>
		<div v-if="hasIdentity" :class="$style.identity">
			<div v-if="view.avatar || view.level != null" :class="$style.avatar">
				<img v-if="available(view.avatar)" :src="view.avatar" :alt="t.field.avatarId" @error="missing.add(view.avatar!)"/>
				<i v-else class="ti ti-user-star"></i>
				<img v-if="available(view.frame)" :class="$style.frame" :src="view.frame" alt="" @error="missing.add(view.frame!)"/>
				<b v-if="view.level != null">Lv.{{ view.level }}</b>
			</div>
			<div :class="$style.info">
				<div v-if="view.nickname || view.appellation" :class="$style.name">
					<b v-if="view.nickname" dir="auto">{{ view.nickname }}</b>
					<span v-if="view.appellation">{{ view.appellation }}</span>
				</div>
				<div v-if="view.region || view.uid" :class="$style.meta">
					<span v-if="view.region">{{ view.region }}</span>
					<span v-if="view.uid">{{ t.field.uid }} {{ view.uid }}</span>
				</div>
			</div>
		</div>
		<div v-if="view.titles.length" :class="$style.titles">
			<template v-for="badge in view.titles" :key="badge.slot">
				<div v-if="available(badge.url)" :class="[$style.badge, { [$style.long]: badge.slot === 0 }]" :title="badge.label">
					<img :src="badge.url" :alt="badge.label" @error="missing.add(badge.url!)"/>
					<span v-if="badge.hearts.length && badge.hearts.every(available)" :class="$style.hearts">
						<img v-for="(icon, i) in badge.hearts" :key="i" :src="icon" alt="" @error="missing.add(icon)"/>
					</span>
					<small v-else-if="badge.grade">Lv.{{ badge.grade }}</small>
				</div>
				<span v-else><i class="ti ti-award"></i> {{ badge.label }}</span>
			</template>
		</div>
		<div v-if="view.signature" :class="$style.signature" dir="auto"><i class="ti ti-quote"></i> {{ view.signature }}</div>
	</div>
	<details v-if="view.members.length" :class="$style.team" open>
		<summary><i class="ti ti-users-group"></i> {{ t.team }} <i class="ti ti-chevron-down"></i></summary>
		<div :class="$style.grid">
			<template v-for="(m, idx) of view.members" :key="idx">
				<div v-if="m" :class="$style.member">
					<img v-if="available(m.image)" :src="m.image" alt="" @error="missing.add(m.image!)"/>
					<i v-else class="ti ti-star"></i>
					<b v-if="m.level != null">Lv.{{ m.level }}</b>
					<span>{{ m.name }}</span>
				</div>
				<div v-else :class="$style.empty" :aria-label="i18n.ts.nothing"><i class="ti ti-minus"></i></div>
			</template>
		</div>
	</details>
</article>
</template>

<script lang="ts" setup>
import { computed, reactive } from 'vue';
import type { Portrait } from './game-profile.js';
import { i18n } from '@/i18n.js';

const props = defineProps<{ view: Portrait }>();
const hasIdentity = computed(() => {
	const { avatar, nickname, level, appellation, region, uid } = props.view;
	return avatar || nickname || level != null || appellation || region || uid;
});
const t = i18n.ts._gameProfile;
const missing = reactive(new Set<string>());

function available(url?: string): boolean {
	return !!url && !missing.has(url);
}
</script>

<style lang="scss" module>
.card {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	align-items: start;
	gap: 14px;
	overflow-wrap: anywhere;
	&:empty { display: none; }
}

.player {
	position: relative;
	isolation: isolate;
	display: grid;
	gap: 13px;
	align-content: center;
	min-width: 0;
	height: 100%;
}

.scene {
	position: absolute;
	z-index: -1;
	inset: 0 0 auto auto;
	width: 42%;
	max-width: 180px;
	height: 100%;
	object-fit: cover;
	object-position: center 32%;
	mask-image: radial-gradient(ellipse at 56% 44%, currentColor, transparent 72%);
	opacity: .23;

	&:only-child {
		position: static;
		height: 125px;
		width: 100%;
		object-fit: contain;
		mask-image: none;
		opacity: 1;
	}
}

.identity, .name, .meta, .titles, .team summary {
	display: flex;
	align-items: center;
	gap: 6px;
}

.identity { gap: 14px; }

.avatar {
	position: relative;
	flex: none;
	width: 58px;
	height: 58px;
	margin-bottom: 4px;
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-buttonBg);
	display: grid;
	place-items: center;

	> i { font-size: 1.6em; opacity: .6; }
	> img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		border-radius: inherit;
	}
	> img.frame {
		position: absolute;
		inset: -13.5%;
		width: 127%;
		height: 127%;
		object-fit: contain;
	}

	> b {
		position: absolute;
		bottom: -6px;
		padding: 2px 7px;
		font-size: .72em;
		border-radius: 20px;
		color: var(--MI_THEME-fgOnAccent);
		background: var(--MI_THEME-accent);
		box-shadow: 0 0 0 2px var(--MI_THEME-panel);
	}
}

.info { min-width: 0; }

.name {
	flex-wrap: wrap;
	line-height: 1.3;
	b {
		color: var(--MI_THEME-fgHighlighted);
		font-size: 1.12em;
	}
	span {
		color: var(--MI_THEME-accent);
		font-weight: bold;
		font-size: .82em;
	}
}

.meta {
	flex-wrap: wrap;
	margin-top: 4px;
	font-size: .8em;
	font-variant-numeric: tabular-nums;

	span + span {
		padding-inline-start: 8px;
		border-inline-start: 1px solid var(--MI_THEME-divider);
	}
}

.titles {
	max-width: 400px;
	gap: 1%;
	flex-wrap: wrap;

	> span {
		border-radius: 5px;
		background: var(--MI_THEME-buttonBg);
		padding: 4px 8px;
		font-size: .8em;
	}
}

.badge {
	position: relative;
	width: 24%;

	&.long { width: 49%; }
	> img { display: block; width: 100%; }
	> small {
		position: absolute;
		top: -3px;
		inset-inline-start: 8%;
		border-radius: 6px;
		padding: 0 3px;
		background: var(--MI_THEME-panel);
		font-size: 10px;
	}
}

.hearts {
	position: absolute;
	display: flex;
	inset: -3% 0 auto 6%;

	img { width: 14%; }
	.long & img { width: 7%; }
	.long & { left: 11%; }
}

.signature {
	white-space: pre-wrap;
	font-size: .87em;
	line-height: 1.5;

	i { color: var(--MI_THEME-accent); }
}

.team {
	min-width: 0;
	summary {
		font-size: .81em;
		font-weight: bold;
		cursor: pointer;
		list-style: none;
		min-height: 25px;
		i:last-child {
			margin-inline-start: auto;
		}
	}
	&[open] summary i:last-child { transform: rotate(180deg); }
}

.grid {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 8px;
	margin-top: 5px;
	max-width: 380px;
}

.member, .empty {
	position: relative;
	text-align: center;
}

.empty {
	display: grid;
	place-items: center;
	border-radius: var(--MI-radius);
	border: 1px dashed var(--MI_THEME-inputBorder);
	opacity: .65;
	min-height: 72px;
}

.member {
	> img, > i {
		display: grid;
		place-items: center;
		width: 100%;
		aspect-ratio: 1;
		object-fit: cover;
		object-position: center 24%;
		border-radius: calc(var(--MI-radius) * .8);
		background: var(--MI_THEME-buttonBg);
	}
	> b {
		position: absolute;
		inset-block-start: 0;
		inset-inline-start: 0;
		padding: 2px 5px 3px 0;
		font-size: 10px;
		border-end-end-radius: 8px;
		background: var(--MI_THEME-panel);
	}
	> span {
		display: block;
		font-weight: 600;
		font-size: clamp(11px, 2cqi, 13px);
		margin-top: 5px;
	}
}

@container (min-width: 535px) {
	.card:has(.player + .team) {
		grid-template-columns: minmax(0, 1fr) 44%;
		gap: clamp(18px, 4cqi, 32px);
	}
}

@container (max-width: 534px) {
	.player { gap: 11px; }
	.grid { max-width: none; }
	.member > img, .member > i { aspect-ratio: 1.18; }
}
</style>

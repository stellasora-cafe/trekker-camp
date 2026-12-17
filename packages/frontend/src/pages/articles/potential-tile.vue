<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<span :class="$style.tile" :style="{ backgroundImage: potentialFrame(card, entry) }">
	<span :class="$style.symbol" :style="{ backgroundImage: 'url(' + potentialAssets + 'generic_potential_icon.png)' }"></span>
	<span v-if="text.character" class="_ellipsis" :class="$style.character">{{ text.character }}</span>
	<span v-if="badge" :class="$style.custom" :title="badge">
		<i class="ti ti-pencil" :aria-label="badge"></i>
	</span>
	<strong :class="$style.title" class="_ellipsis">{{ text.name || i18n.ts._potential.blank }}</strong>
	<span v-if="levelLabel(card)" class="_ellipsis" :class="$style.level" :title="card.levelText">{{ levelLabel(card) }}</span>
	<span :class="$style.brief">{{ text.brief || text.full }}</span>
</span>
</template>

<script lang="ts" setup>
import { computed } from 'vue';
import { i18n } from '@/i18n.js';
import { levelLabel, potentialAssets, potentialFrame } from './potential-catalog.js';
import { potentialText } from './potential.js';
import type { PotentialCard, PotentialRef } from './potential.js';

const props = defineProps<{ card: PotentialRef; entry?: PotentialCard }>();
const text = computed(() => potentialText(props.card, props.entry));
const badge = computed(() => text.value.customCard ? i18n.ts._potential.creatorMade : text.value.customized ? i18n.ts._potential.customized : null);
</script>

<style lang="scss" module>
.tile {
	display: block;
	position: relative;
	container-type: inline-size;
	width: 100%;
	aspect-ratio: 500 / 708;
	overflow: hidden;
	border-radius: 6px;
	color-scheme: light;
	background: Canvas no-repeat center / 100% 100%;
	box-shadow: inset 0 0 0 1px var(--MI_THEME-divider), 0 2px 5px var(--MI_THEME-shadow);
	color: var(--MI_THEME-fgOnWhite);
	white-space: normal;
	text-align: center;
	font-weight: 600;
	line-height: 1.25;
	font-family: inherit;
	> * { position: absolute; }
}

.symbol {
	inset: 4% 18% 51%;
	background: no-repeat center / contain;
}

.character, .custom {
	top: 5%;
	border-radius: 12px;
	padding: 2px 6px;
	font-size: clamp(10px, 7cqw, 13px);
	background: color-mix(in srgb, var(--MI_THEME-fgOnWhite) 74%, transparent);
	color: Canvas;
}

.character { left: 6%; max-width: 61%; }
.custom { right: 6%; padding-inline: 3px; }

.title {
	left: 7%;
	right: 7%;
	top: 51%;
	font-size: clamp(12px, 9.2cqw, 18px);
	font-weight: 800;
}

.level {
	left: 13%;
	right: 13%;
	top: 61%;
	background: color-mix(in srgb, var(--MI_THEME-accent) 17%, Canvas);
	border-radius: 3px;
	color: var(--MI_THEME-fgOnWhite);
	font-size: clamp(10px, 7cqw, 13px);
	line-height: 1.35;
}

.brief {
	inset: 70% 9% auto;
	font-size: clamp(12px, 7.3cqw, 15px);
	text-align: start;
	color: var(--MI_THEME-fgOnWhite);
	font-weight: 500;
	line-height: 1.4;
	overflow: hidden;
	overflow-wrap: anywhere;
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 3;
}

@container (max-width: 149px) {
	.brief { -webkit-line-clamp: 2; }
}

@container (max-width: 115px) {
	.title { top: 57%; }
	.level { top: 75%; }
	.brief { display: none; }
	.character { max-width: 57%; padding-inline: 3px; }
	.custom { right: 4%; }
}
</style>

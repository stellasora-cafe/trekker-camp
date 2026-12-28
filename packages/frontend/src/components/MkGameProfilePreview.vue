<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkA v-if="!isEnabledUrlPreview" class="_link" :class="$style.plain" :to="link.path" @keydown.enter.stop>{{ t.title }}</MkA>
<MkA v-else :to="link.path" :class="$style.card" @keydown.enter.stop>
	<img v-if="view?.showCard && !missing.has(view.showCard)" :src="view.showCard" alt="" :class="$style.scene" loading="lazy" @error="missing.add(view.showCard!)"/>
	<div :class="$style.heading">
		<i class="ti ti-id-badge-2" aria-hidden="true"></i>
		{{ t.title }}
		<span :class="$style.region">{{ view?.region }}</span>
		<i class="ti ti-arrow-right" aria-hidden="true"></i>
	</div>
	<div v-if="view" :class="$style.player">
		<div v-if="view.avatar && !missing.has(view.avatar)" :class="$style.avatar">
			<img :src="view.avatar" alt="" loading="lazy" @error="missing.add(view.avatar)"/>
			<img v-if="view.frame && !missing.has(view.frame)" :class="$style.frame" :src="view.frame" alt="" loading="lazy" @error="missing.add(view.frame!)"/>
		</div>
		<div :class="$style.info">
			<div :class="$style.name">
				<strong dir="auto">{{ view.nickname || t.game }}</strong>
				<span v-if="view.level != null">Lv.{{ view.level }}</span>
			</div>
			<div v-if="view.appellation" :class="$style.appellation" dir="auto">{{ view.appellation }}</div>
			<div v-if="view.description" :class="$style.description" dir="auto">{{ view.description }}</div>
		</div>
	</div>
	<div v-else :class="$style.status">{{ loading ? i18n.ts.loading : failed ? t.failed : t.unavailable }}</div>
</MkA>
</template>

<script lang="ts" setup>
import { computed, onActivated, onDeactivated, reactive, ref, shallowRef, watch } from 'vue';
import { i18n } from '@/i18n.js';
import { hasVisibleContent, previewArtwork, profilePreview, publicCardForLink } from '@/pages/user/game-profile.js';
import type { ProfilePreview } from '@/pages/user/game-profile.js';
import { prefer } from '@/preferences.js';
import type { GameProfileLink } from '@/utility/game-profile-link.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { isEnabledUrlPreview } from '@/utility/url-preview.js';

const props = defineProps<{ link: GameProfileLink }>();
const t = i18n.ts._gameProfile;
const view = shallowRef<ProfilePreview>();
const missing = reactive(new Set<string>());
const loading = ref(false);
const failed = ref(false);
const active = ref(true);
const thumbnails = computed(() => !prefer.r.dataSaver.value.urlPreviewThumbnail);

onDeactivated(() => { active.value = false; });
onActivated(() => { active.value = true; });

watch([() => props.link.userId, () => props.link.cardId, active, isEnabledUrlPreview, thumbnails], async ([userId, cardId, visible, enabled, images], _, onCleanup) => {
	view.value = undefined;
	missing.clear();
	failed.value = false;
	if (!visible || !enabled) return;
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	loading.value = true;
	try {
		// Keep the viewer for block checks, but only request the public summary.
		const { profiles } = await misskeyApi('game-profiles/show', {
			userId, cardId, audience: 'public', summary: true,
		}, undefined, controller.signal, 'network-only');
		const card = publicCardForLink(profiles, cardId);
		if (controller.signal.aborted || !card || !hasVisibleContent(card)) return;
		view.value = profilePreview(card);
		const index = images && previewArtwork(card);
		if (index) {
			const art = await index;
			if (!controller.signal.aborted) view.value = profilePreview(card, art);
		}
	} catch {
		if (!controller.signal.aborted) failed.value = true;
	} finally {
		if (!controller.signal.aborted) loading.value = false;
	}
}, { immediate: true });
</script>

<style lang="scss" module>
.plain {
	display: block;
}

.card {
	display: block;
	position: relative;
	isolation: isolate;
	overflow: hidden;
	margin-block: 8px;
	padding: 12px 16px 15px;
	border: 1px solid var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
	color: var(--MI_THEME-fg);
	white-space: normal;
	line-height: 1.4;
	text-align: start;

	&:hover, &:focus-visible {
		text-decoration: none;
		border-color: var(--MI_THEME-accent);
		background: var(--MI_THEME-panelHighlight);
	}
}

.scene {
	position: absolute;
	z-index: -1;
	inset: 0 0 0 auto;
	height: 100%;
	width: min(45%, 180px);
	object-fit: cover;
	object-position: center 28%;
	mask-image: linear-gradient(to right, transparent, currentColor);
	opacity: .25;
}

.heading, .player, .name {
	display: flex;
	align-items: center;
	gap: 6px;
}

.heading {
	font-size: .85em;
	> i { font-size: 1.15em; color: var(--MI_THEME-accent); }
}

.region {
	margin-inline-start: auto;
}

.player {
	margin-top: 10px;
	gap: 14px;
}

.avatar {
	position: relative;
	flex: none;
	width: clamp(40px, 16%, 56px);
	aspect-ratio: 1;

	> img {
		display: block;
		width: 100%;
		height: 100%;
		border-radius: var(--MI-radius);
		object-fit: cover;
	}

	> .frame {
		position: absolute;
		inset: -13.5%;
		width: 127%;
		height: 127%;
		object-fit: contain;
	}
}

.info {
	min-width: 0;
	flex: 1;
}

.name strong, .appellation, .description {
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}

.name {
	> strong { font-size: 1.15em; }
	> span {
		flex: none;
		padding: 1px 7px;
		border-radius: 999px;
		color: var(--MI_THEME-accent);
		background: var(--MI_THEME-accentedBg);
		font-weight: bold;
		font-size: .78em;
	}
}

.appellation {
	font-size: .85em;
	color: var(--MI_THEME-accent);
}

.description, .status {
	margin-top: 3px;
	font-size: .9em;
	opacity: .85;
}
</style>

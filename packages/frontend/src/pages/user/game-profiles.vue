<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section v-if="cards.length || owner || cardId" :class="[$style.shell, cardId ? '_panel' : $style.embedded]" :aria-label="t.title">
	<div v-if="busy && !selected" role="status">{{ i18n.ts.loading }}</div>
	<div v-else-if="error" role="alert">{{ t.failed }} <button class="_textButton" @click="refresh">{{ i18n.ts.retry }}</button></div>
	<template v-else-if="selected">
		<header v-if="!audience && !showShare" :class="$style.heading">
			<strong><i class="ti ti-device-gamepad-2"></i> {{ cardId ? t.title : t.game }}</strong>
			<label v-if="cards.length > 1" :class="$style.picker" :title="t.account">
				<i v-if="selected.primary" class="ti ti-star-filled" :title="t.primary"></i>
				<span>{{ selected.active ? t.account : t.archived }}</span>
				<i class="ti ti-chevron-down"></i>
				<select v-model="choice" :aria-label="t.account" :disabled="busy">
					<option v-for="(item, i) in cards" :key="item.id" :value="item.id">{{ cardLabel(item, i) }}</option>
				</select>
			</label>
			<button class="_button" :class="$style.icon" :aria-label="t.refresh" :title="t.refresh" :disabled="busy" @click="refresh"><i class="ti ti-refresh"></i></button>
			<button v-if="canManage && selected.active" class="_button" :class="$style.icon" :title="t.privacy" :aria-label="t.privacy" :aria-expanded="showSettings" :disabled="busy" @click="toggleSettings()"><i class="ti ti-adjustments"></i><span>{{ t.privacy }}</span></button>
			<button v-if="selected.active" class="_button" :class="[$style.icon, $style.send]" :disabled="busy" :aria-label="i18n.ts.share" :title="i18n.ts.share" @click="toggleShare"><i class="ti ti-share"></i><span>{{ i18n.ts.share }}</span></button>
		</header>
		<div v-if="audience" :class="[$style.row, $style.hint]">
			<span>{{ audience === 'public' ? t.previewPublic : t.previewFollowers }} · {{ t.previewHint }}</span>
			<button class="_textButton" @click="audience = undefined">{{ i18n.ts.close }}</button>
		</div>
		<template v-if="display && !showShare">
			<GameProfileCard :key="display.id" :view="portrait(display, art)"/>
			<GameProfileDetails v-if="display.available?.length || display.stats" :key="display.id + (audience ?? '')" :userId="userId" :card="display" :art="art" :audience="audience"/>
			<footer :class="$style.credit">
				<a :href="noyaBoxUrl" target="_blank" rel="noopener noreferrer" :title="t.toolbox">
					<img v-if="!iconFailed" :src="noyaBoxIcon" alt="" width="25" height="25" decoding="async" @error="iconFailed = true"/>
					<i v-else class="ti ti-tool"></i>
					<span>{{ t.syncSource }}</span><i class="ti ti-external-link"></i>
				</a>
				<time v-if="display.updatedAt" :datetime="new Date(display.updatedAt).toISOString()" :title="t.field.updatedAt">{{ new Date(display.updatedAt).toLocaleString() }}</time>
				<span v-if="display.visibility && display.active && !showSettings"><i class="ti ti-shield-lock"></i> {{ labels[visibleAudience(display.visibility)] }}</span>
			</footer>
		</template>
		<div v-else-if="!showShare" role="status">{{ previewLoading ? i18n.ts.loading : previewError ? t.failed : t.unavailable }}</div>
		<template v-if="!audience">
			<div v-if="!selected.active && owner" :class="$style.hint"><i class="ti ti-archive"></i> {{ t.archiveHint }}</div>
			<button v-if="canManage && !selected.active" class="_button" :class="[$style.action, $style.danger]" :disabled="busy" @click="change('delete')">{{ t.deleteCloud }}</button>
			<button v-if="showShare" class="_textButton" :class="$style.close" @click="toggleShare"><i class="ti ti-x"></i> {{ i18n.ts.close }}</button>
			<GameProfileShare v-if="showShare" :key="selected.id" :userId="userId" :cardId="selected.id" :owner="owner"
				:canPublishBasic="canManage && hasBasicContent(portrait(selected, art))"
				@settings="toggleSettings()" @publishBasic="toggleSettings(true)"/>
			<section v-if="canManage && showSettings" :class="$style.settings">
				<div :class="$style.row">
					<button class="_button" :class="$style.action" :disabled="busy" @click="audience = 'public'"><i class="ti ti-eye"></i> {{ t.previewPublic }}</button>
					<button class="_button" :class="$style.action" :disabled="busy" @click="audience = 'followers'">{{ t.previewFollowers }}</button>
					<button v-if="!selected.primary" class="_button" :class="$style.action" :disabled="busy" @click="change('primary')"><i class="ti ti-star"></i> {{ t.makePrimary }}</button>
				</div>
				<GameProfilePrivacy v-if="draft" v-model="draft" :disabled="busy"/>
				<div :class="$style.row">
					<button class="_button" :class="[$style.action, $style.danger]" :disabled="busy" @click="change('unbind')">{{ t.unbind }}</button>
					<button class="_button" :class="$style.action" :disabled="busy" @click="toggleSettings()">{{ i18n.ts.cancel }}</button>
					<button class="_button" :class="[$style.action, $style.share]" :disabled="busy" @click="change('privacy')">{{ previewAfterSave ? t.saveAndShare : i18n.ts.save }}</button>
				</div>
			</section>
		</template>
	</template>
	<div v-else-if="cardId">{{ t.unavailable }}</div>
	<div v-else-if="owner" :class="$style.connect">
		<img v-if="!iconFailed" :src="noyaBoxIcon" alt="" width="42" height="42" decoding="async" @error="iconFailed = true"/>
		<div>
			<a :href="noyaBoxUrl" target="_blank" rel="noopener noreferrer">{{ t.toolbox }} <i class="ti ti-external-link"></i></a>
			<div :class="$style.hint">{{ t.connect }}</div>
		</div>
		<button class="_button" :class="$style.icon" :aria-label="t.refresh" :title="t.refresh" @click="refresh"><i class="ti ti-refresh"></i></button>
	</div>
</section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onActivated, onDeactivated, onUnmounted, ref, shallowRef, watch } from 'vue';
import GameProfileCard from './game-profile-card.vue';
import GameProfilePrivacy from './game-profile-privacy.vue';
import { cardLabel, fields, getArtwork, hasBasicContent, hasVisibleContent, noyaBoxIcon, noyaBoxUrl, portrait, visibleAudience, withBasicVisibility } from './game-profile.js';
import type { Artwork, Card, Visibility } from './game-profile.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const GameProfileDetails = defineAsyncComponent(() => import('./game-profile-details.vue'));
const GameProfileShare = defineAsyncComponent(() => import('./game-profile-share.vue'));
const props = defineProps<{ userId: string; cardId?: string }>();
const t = i18n.ts._gameProfile;
const labels = { private: t.private, followers: t.followers, public: i18n.ts.public };
const owner = computed(() => $i?.id === props.userId);
const cards = shallowRef<Card[]>([]);
const choice = ref('');
const selected = computed(() => cards.value.find(c => c.id === choice.value));
const canManage = computed(() => owner.value && selected.value?.revision != null);
const initialVisibility = computed(() => {
	const visibility = selected.value?.visibility;
	return visibility && { ...visibility, card: visibleAudience(visibility) };
});
const draft = ref<Visibility>();
const busy = ref(false);
const error = ref(false);
const iconFailed = ref(false);
const showSettings = ref(false);
const showShare = ref(false);
const returnToShare = ref(false);
const previewAfterSave = computed(() => returnToShare.value && draft.value && visibleAudience(draft.value) === 'public');
let resumeShareId: string | undefined;
const audience = ref<'public' | 'followers'>();
const preview = shallowRef<Card>();
const previewLoading = ref(false);
const previewError = ref(false);
const display = computed(() => audience.value ? preview.value : selected.value);
const art = shallowRef<Artwork>({});
const reload = ref(0);
const active = ref(true);

function refresh() {
	if (!busy.value) reload.value++;
}

function toggleSettings(publishBasic = false) {
	if (busy.value || !canManage.value) return;
	const visibility = initialVisibility.value;
	if (!visibility) return;
	returnToShare.value = showShare.value;
	showShare.value = false;
	showSettings.value = !showSettings.value;
	draft.value = publishBasic ? withBasicVisibility(visibility, 'public') : { ...visibility };
}

function toggleShare() {
	if (busy.value || !selected.value?.active) return;
	showShare.value = !showShare.value;
	showSettings.value = false;
}

watch(selected, () => {
	showSettings.value = false;
	showShare.value = false;
	draft.value = undefined;
	audience.value = undefined;
}, { flush: 'sync' });

watch([() => props.userId, () => props.cardId, active, reload], async ([userId, cardId, visible], _, onCleanup) => {
	const resumeShare = resumeShareId;
	resumeShareId = undefined;
	cards.value = [];
	error.value = false;
	if (!visible) return;
	busy.value = true;
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	try {
		const { profiles } = await misskeyApi('game-profiles/show', { userId, cardId, summary: true }, undefined, controller.signal);
		if (controller.signal.aborted) return;
		cards.value = profiles.filter(c => (!cardId || c.id === cardId) && (owner.value || hasVisibleContent(c)));
		choice.value = selected.value?.id ?? cards.value.find(c => c.active && c.primary)?.id ?? cards.value.find(c => c.active)?.id ?? cards.value[0]?.id ?? '';
		if (resumeShare && selected.value?.id === resumeShare && selected.value.active) showShare.value = true;
	} catch {
		if (!controller.signal.aborted) error.value = true;
	} finally {
		if (!controller.signal.aborted) busy.value = false;
	}
}, { immediate: true });

watch([audience, selected], async ([scope, card], _, onCleanup) => {
	preview.value = undefined;
	previewError.value = false;
	if (!scope || !card) return;
	previewLoading.value = true;
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	try {
		const { profiles } = await misskeyApi('game-profiles/show', {
			userId: props.userId, cardId: card.id, audience: scope, summary: true,
		}, undefined, controller.signal);
		if (!controller.signal.aborted) preview.value = profiles.find(c => c.id === card.id && hasVisibleContent(c));
	} catch {
		if (!controller.signal.aborted) previewError.value = true;
	} finally {
		if (!controller.signal.aborted) previewLoading.value = false;
	}
});

watch(display, async (card, _, onCleanup) => {
	art.value = {};
	if (!card) return;
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	const manifest = await getArtwork(card.region, controller.signal).catch(() => ({}));
	if (!controller.signal.aborted) art.value = manifest;
});

async function change(action: 'privacy' | 'primary' | 'unbind' | 'delete') {
	const card = selected.value;
	if (busy.value || !owner.value || !card || card.revision == null) return;
	busy.value = true;
	try {
		const target = { id: card.id, revision: card.revision };
		switch (action) {
			case 'privacy': {
				const before = initialVisibility.value;
				if (!draft.value || !before || !card.visibility) return;
				const visibility: Partial<Visibility> = {};
				for (const key of fields) {
					if (key !== 'card' && before[key] !== draft.value[key]) visibility[key] = draft.value[key];
				}
				// A legacy card might already have a wider ceiling than its visible fields.
				const scope = visibleAudience(draft.value);
				if (scope !== card.visibility.card && (scope !== before.card || Object.keys(visibility).length)) visibility.card = scope;
				if (Object.keys(visibility).length) await misskeyApi('game-profiles/update', { ...target, visibility });
				if (selected.value === card && previewAfterSave.value) resumeShareId = card.id;
				break;
			}
			case 'primary':
				await misskeyApi('game-profiles/update', { ...target, primary: true });
				break;
			case 'unbind':
			case 'delete': {
				const removing = action === 'delete';
				const prompt = removing ? t.deleteCloud : t.unbind;
				const { canceled } = await os.confirm({
					type: 'warning', title: prompt, okText: prompt,
					text: cardLabel(card, cards.value.indexOf(card)) + '\n' + (removing ? t.deleteConfirm : t.unbindConfirm),
				});
				if (canceled || card !== selected.value || !active.value) return;
				if (removing) {
					await misskeyApi('game-profiles/delete', target);
				} else {
					await misskeyApi('game-profiles/unbind', target);
				}
				break;
			}
		}
		if (selected.value === card) reload.value++;
	} catch {
		if (selected.value === card) os.toast(t.error);
	} finally {
		if (selected.value === card) busy.value = false;
	}
}

onDeactivated(() => { active.value = false; });
onActivated(() => { active.value = true; });
onUnmounted(() => { active.value = false; });
</script>

<style lang="scss" module>
.shell {
	padding: var(--MI-margin);
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 12px;
	container-type: inline-size;
	color: var(--MI_THEME-fg);
}

.row {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;

	> span:last-child {
		margin-inline-start: auto;
	}
}

.embedded {
	border-block-start: solid .5px var(--MI_THEME-divider);
	padding: 14px 24px;
}

.connect, .heading, .credit, .credit a {
	display: flex;
	align-items: center;
}

.connect {
	gap: 12px;
	> div { margin-inline-end: auto; }
	a { color: var(--MI_THEME-accent); font-weight: bold; }
}

.heading {
	gap: 6px;
	strong {
		display: flex;
		align-items: center;
		gap: 7px;
		color: var(--MI_THEME-fgHighlighted);
		> i { color: var(--MI_THEME-accent); font-size: 1.25em; }
	}
}

.picker {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	position: relative;
	min-width: 0;
	font-size: .82em;
	padding: 7px;
	border-radius: var(--MI-radius);
	> i:first-child { color: var(--MI_THEME-warn); }
	> span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	> select {
		cursor: pointer;
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		font-size: 1rem;
		opacity: 0;
	}
	&:focus-within { outline: 2px solid var(--MI_THEME-accent); }
}

.icon, .picker {
	&:hover, &[aria-expanded=true] {
		color: var(--MI_THEME-accent);
		background: var(--MI_THEME-buttonHoverBg);
	}
}

.icon {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	border-radius: 999px;
	min-height: 34px;
	min-width: 34px;
	font-size: .82em;
	gap: 5px;
	padding: 0 8px;

	i { font-size: 1.28em; }
	&:first-of-type { margin-inline-start: auto; }
	&:disabled { opacity: .6; cursor: wait; }
}

.send {
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
	padding-inline: 12px;
	font-weight: bold;
}

.close {
	justify-self: end;
}

.credit {
	font-size: .79em;
	column-gap: 12px;
	row-gap: 6px;
	flex-wrap: wrap;
	color: color-mix(in srgb, var(--MI_THEME-fg) 82%, var(--MI_THEME-panel));

	a {
		gap: 5px;
		font-weight: 600;
		margin-inline-end: auto;
		color: var(--MI_THEME-fg);
		&:hover { color: var(--MI_THEME-accent); }
	}
}

@container (max-width: 540px) {
	.heading {
		gap: 2px;
		strong { white-space: nowrap; font-size: .94em; }
		.icon {
			padding: 0;
			span { display: none; }
			i { font-size: 17px; }
		}
	}
	.picker > i:first-child { display: none; }
}

@container (max-width: 500px) {
	.embedded { padding: 12px 16px; }
}

@container (max-width: 350px) {
	.picker {
		flex: none;
		padding: 6px;
		> span { display: none; }
		> i:last-of-type { font-size: 16px; }
	}
	.heading .icon { min-width: 30px; }
}

.action {
	padding: 8px 12px;
	font-size: .85em;
	border-radius: 18px;
	line-height: 1.35;
	background: var(--MI_THEME-buttonBg);
	color: var(--MI_THEME-fgHighlighted);
	cursor: pointer;

	&:hover { background: var(--MI_THEME-buttonHoverBg); }
	&:disabled { opacity: .6; cursor: wait; }
}

.action.share {
	margin-inline-start: auto;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	font-weight: bold;
	padding-inline: 18px;

	&:hover { background: color-mix(in srgb, var(--MI_THEME-fg) 12%, var(--MI_THEME-accent)); }
}

.hint {
	font-size: .8em;
	line-height: 1.5;
	color: color-mix(in srgb, var(--MI_THEME-fg) 84%, var(--MI_THEME-panel));

	> button {
		margin-inline-start: auto;
	}
}

.settings {
	padding-block-start: var(--MI-margin);
	border-top: solid 1px var(--MI_THEME-divider);
}

.danger {
	margin-inline-end: auto;
	background: transparent;
	color: var(--MI_THEME-error);
}

@container (max-width: 450px) {
	.action { padding-inline: 10px; }
}
</style>

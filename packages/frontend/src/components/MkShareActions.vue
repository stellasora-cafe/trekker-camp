<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<div :class="$style.link">
		<input ref="linkInput" :value="data.url" :aria-label="i18n.ts.copyLink" readonly @focus="linkInput?.select()"/>
		<button type="button" class="_button" @click="copyLink"><i aria-hidden="true" class="ti ti-link"></i> {{ i18n.ts.copyLink }}</button>
	</div>
	<div :class="$style.actions">
		<template v-if="image !== undefined">
			<button type="button" class="_button" :disabled="!image || busy" @click="save"><i aria-hidden="true" class="ti ti-download"></i> {{ i18n.ts._desktop.saveImage }}</button>
			<button type="button" class="_button" :disabled="!image || !canCopyImage || busy" @click="copyImage"><i aria-hidden="true" class="ti ti-copy"></i> {{ t.copyImage }}</button>
		</template>
		<button type="button" class="_button" @click="compose"><i aria-hidden="true" class="ti ti-pencil"></i> {{ t.compose }}</button>
		<button type="button" class="_button" :disabled="!canShare" @click="systemShare"><i aria-hidden="true" class="ti ti-share"></i> {{ t.systemShare }}</button>
	</div>
	<small v-if="(image !== undefined && !canCopyImage) || !canShare">{{ t.fallback }}</small>
</div>
</template>

<script lang="ts" setup>
import { computed, ref, useTemplateRef } from 'vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { clipboardImage } from '@/utility/share-image.js';

const props = defineProps<{
	data: { title: string; url: string; text?: string };
	image?: string;
	articleShareId?: string;
	verifiedImage: () => Promise<Blob>;
}>();
const emit = defineEmits<{ (ev: 'compose'): void }>();
const t = i18n.ts._gameProfile;
const linkInput = useTemplateRef('linkInput');
const busy = ref(false);
const canCopyImage = typeof createImageBitmap === 'function' && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function'
	&& (!ClipboardItem.supports || ClipboardItem.supports('image/png'));
const canShare = computed(() => typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare(props.data)));

async function copyLink() {
	try {
		await navigator.clipboard.writeText(props.data.url);
		os.toast(i18n.ts.copiedToClipboard);
	} catch {
		linkInput.value?.focus();
		linkInput.value?.select();
	}
}

async function save() {
	if (!props.image || busy.value) return;
	busy.value = true;
	try {
		const preview = props.image;
		await props.verifiedImage();
		if (props.image !== preview) return;
		const a = window.document.createElement('a');
		a.href = preview;
		a.download = 'trekker-camp.jpg';
		a.click();
	} catch {
		os.toast(t.changed);
	} finally {
		busy.value = false;
	}
}

async function copyImage() {
	if (!props.image || !canCopyImage || busy.value) return;
	busy.value = true;
	let changed = false;
	try {
		// Start the clipboard operation during the click, even if permission checks need a round trip.
		const image = props.verifiedImage();
		void image.catch(() => { changed = true; });
		await navigator.clipboard.write([new ClipboardItem({ 'image/png': image.then(clipboardImage) })]);
		os.toast(i18n.ts.copiedToClipboard);
	} catch {
		os.toast(changed ? t.changed : t.fallback);
	} finally {
		busy.value = false;
	}
}

function compose() {
	emit('compose');
	void os.post({ initialText: props.data.title + '\n' + props.data.url, initialLocalOnly: true, articleShareId: props.articleShareId });
}

async function systemShare() {
	if (!canShare.value) return;
	try {
		await navigator.share(props.data);
	} catch (err) {
		if (!(err instanceof DOMException && err.name === 'AbortError')) os.toast(t.fallback);
	}
}
</script>

<style lang="scss" module>
.root {
	display: grid;
	gap: 10px;
	container-type: inline-size;

	button {
		min-height: 40px;
		padding: 8px 12px;
		border-radius: 12px;
		background: var(--MI_THEME-buttonBg);
		font-size: .94em;
		font-weight: 600;
		transition: background-color .16s ease;

		i { margin-inline-end: 4px; }

		&:hover:not(:disabled) { background: var(--MI_THEME-buttonHoverBg); }
		&:disabled { opacity: .5; cursor: not-allowed; }
	}

	small {
		color: var(--MI_THEME-fg);
		opacity: .78;
		line-height: 1.5;
		text-align: center;
	}
}

.link {
	display: flex;
	padding: 4px;
	border-radius: 16px;
	border: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);

	input {
		min-width: 0;
		flex: 1;
		padding: 0 10px;
		color: var(--MI_THEME-fg);
		background: transparent;
		border: none;
		border-radius: 10px;
		font: inherit;
		font-size: .9em;
		text-overflow: ellipsis;
	}

	button {
		color: var(--MI_THEME-fgOnAccent);
		background: var(--MI_THEME-accent);

		&:hover:not(:disabled) { background: color-mix(in srgb, var(--MI_THEME-accent) 88%, var(--MI_THEME-fg)); }
	}
}

.actions {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 8px;

	@container (max-width: 320px) {
		button {
			padding-inline: 6px;
			font-size: .875em;
		}
	}

	@container (max-width: 260px) {
		grid-template-columns: 1fr;
	}
}
</style>

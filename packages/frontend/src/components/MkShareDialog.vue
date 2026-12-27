<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModal ref="modal" @click="close" @esc="close" @closed="emit('closed')">
	<div role="dialog" aria-modal="true" :aria-label="i18n.ts._gameProfile.sharePreview" class="_popup" :class="$style.root">
		<header :class="$style.header">
			<span><i aria-hidden="true" class="ti ti-share"></i> {{ i18n.ts._gameProfile.sharePreview }}</span>
			<button type="button" class="_button" :aria-label="i18n.ts.close" @click="close"><i aria-hidden="true" class="ti ti-x"></i></button>
		</header>
		<MkSharePanel :target="target" :class="$style.body" @compose="close"/>
	</div>
</MkModal>
</template>

<script lang="ts" setup>
import { useTemplateRef } from 'vue';
import type { ShareTarget } from '@/utility/share.js';
import MkModal from '@/components/MkModal.vue';
import MkSharePanel from '@/components/MkSharePanel.vue';
import { i18n } from '@/i18n.js';

defineProps<{ target: ShareTarget }>();
const emit = defineEmits<{ (ev: 'closed'): void }>();
const modal = useTemplateRef('modal');

function close() {
	modal.value?.close();
}
</script>

<style lang="scss" module>
.root {
	box-sizing: border-box;
	display: flex;
	flex-direction: column;
	width: min(100%, 496px);
	max-height: min(calc(100dvh - 64px), 92dvh);
	margin: auto;
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	overflow: hidden;

	@media (max-width: 500px) {
		max-height: calc(100dvh - 32px - env(safe-area-inset-top, 0px));
	}
}

.header {
	flex-shrink: 0;
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 8px 10px 8px 20px;
	font-weight: bold;

	span i {
		margin-inline-end: 6px;
		color: var(--MI_THEME-accent);
	}

	button {
		width: 38px;
		height: 38px;
		border-radius: 50%;
		&:hover { background: var(--MI_THEME-buttonHoverBg); }
	}
}

.body {
	overflow: auto;
	padding: 4px 18px max(18px, env(safe-area-inset-bottom));
}
</style>

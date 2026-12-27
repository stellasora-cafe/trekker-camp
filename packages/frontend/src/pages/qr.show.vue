<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<MkSharePanel :target="target" :rotated="rotated" :class="$style.panel">
		<template #controls>
			<button type="button" class="_button" :class="$style.rotate" :aria-label="i18n.ts._qr.rotateCard" :aria-pressed="rotated" @click="rotate">
				<i aria-hidden="true" class="ti ti-rotate"></i>
			</button>
		</template>
	</MkSharePanel>
</div>
</template>

<script lang="ts" setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import MkSharePanel from '@/components/MkSharePanel.vue';
import { ensureSignin } from '@/i.js';
import { i18n } from '@/i18n.js';
import { profileShareTarget } from '@/utility/share.js';

const $i = ensureSignin();
const target = computed(() => profileShareTarget($i));
const rotated = ref(false);
const motion = window.DeviceOrientationEvent as typeof DeviceOrientationEvent & { requestPermission?: () => Promise<PermissionState> } | undefined;

// Flip only the card when showing it across the table, leaving the controls facing the owner.
let upsideDown = false;

function handleOrientationChange(event: DeviceOrientationEvent) {
	if (event.beta == null || Math.abs(event.beta) < 3) return;
	const next = event.beta < 0;
	if (upsideDown !== next) {
		upsideDown = next;
		rotated.value = next;
	}
}

function rotate() {
	rotated.value = !rotated.value;
	if (motion?.requestPermission) void motion.requestPermission().catch(() => {});
}

onMounted(() => window.addEventListener('deviceorientation', handleOrientationChange));
onUnmounted(() => window.removeEventListener('deviceorientation', handleOrientationChange));
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex: 1;
	align-items: center;
	justify-content: center;
}

.panel {
	width: min(100%, 468px);
	box-sizing: border-box;
	margin-block: auto;
	padding: clamp(12px, 3vw, 22px);
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-panel);
}

.rotate {
	position: absolute;
	top: 8px;
	right: 8px;
	width: 40px;
	height: 40px;
	border-radius: 50%;
	color: var(--MI_THEME-fg);
	background: var(--MI_THEME-panel);
	box-shadow: 0 2px 8px var(--MI_THEME-shadow);

	&:hover { background: var(--MI_THEME-buttonHoverBg); }
}
</style>

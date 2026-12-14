<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModal ref="modal" preferType="dialog" @click="close" @esc="close" @closed="emit('closed')">
	<div :class="$style.root" class="_gaps">
		<div :class="$style.header">
			<MkAvatar :user="peer" :class="$style.avatar"/>
			<div :class="$style.peerMeta">
				<div :class="$style.title">{{ i18n.ts._heartlink.verifyContact }}</div>
				<div :class="$style.peerName">
					<MkUserName :user="peer"/> (<MkAcct :user="peer"/>)
				</div>
			</div>
		</div>

		<MkInfo v-if="!loading && !problem" :warn="status === 'identity_changed'">
			{{ statusLabel }}
		</MkInfo>

		<div v-if="loading">
			<MkLoading/>
		</div>

		<template v-else-if="problem">
			<MkInfo warn>{{ problem }}</MkInfo>
			<MkButton @click="load">{{ i18n.ts.retry }}</MkButton>
		</template>

		<template v-else>
			<p :class="$style.description">{{ i18n.ts._heartlink.verifyContactDescription }}</p>

			<div v-if="myPublicCode" :class="$style.codeCard">
				<div :class="$style.codeLabel">{{ i18n.ts._heartlink.myPublicCode }}</div>
				<code :class="$style.codeValue" class="_selectable">{{ myPublicCode }}</code>
				<MkButton small @click="copyCode(myPublicCode)">
					<i class="ti ti-copy"></i> {{ i18n.ts._heartlink.copyCode }}
				</MkButton>
			</div>

			<div v-if="bilateralCode" :class="$style.codeCard">
				<div :class="$style.codeLabel">{{ i18n.ts._heartlink.bilateralCode }}</div>
				<code :class="$style.codeValue" class="_selectable">{{ bilateralCode }}</code>
				<p :class="$style.description">{{ i18n.ts._heartlink.bilateralCodeHint }}</p>
				<div class="_buttons">
					<MkButton small @click="copyCode(bilateralCode)">
						<i class="ti ti-copy"></i> {{ i18n.ts._heartlink.copyCode }}
					</MkButton>
					<MkButton v-if="qrPayloadB64" small @click="copyCode(qrPayloadB64)">
						<i class="ti ti-qrcode"></i> {{ i18n.ts._heartlink.bilateralQr }}
					</MkButton>
				</div>
			</div>

			<div v-if="bilateralCode" :class="$style.verifyBox" class="_gaps_s">
				<MkInput
					v-model="scannedPayload"
					:placeholder="i18n.ts._heartlink.scanOrPasteQrPlaceholder"
				>
					<template #label>{{ i18n.ts._heartlink.scanOrPasteQr }}</template>
				</MkInput>
				<MkButton primary full :disabled="!scannedPayload.trim()" @click="verifyPayload">
					<i class="ti ti-shield-check"></i> {{ i18n.ts._heartlink.verifyNow }}
				</MkButton>
			</div>
		</template>

		<div :class="$style.footer">
			<MkButton @click="close">{{ i18n.ts.close }}</MkButton>
		</div>
	</div>
</MkModal>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import { fromBase64Url, toBase64Url } from '@trekker-camp/heartlink-crypto';
import MkModal from '@/components/MkModal.vue';
import MkButton from '@/components/MkButton.vue';
import MkInput from '@/components/MkInput.vue';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { ensureSignin } from '@/i.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { heartlinkError } from '@/utility/heartlink/access.js';

const props = defineProps<{
	peer: Misskey.entities.UserLite;
}>();

const emit = defineEmits<{
	(ev: 'closed'): void;
}>();

const $i = ensureSignin();
const modal = useTemplateRef('modal');
const loading = ref(true);
const problem = ref('');
const status = ref<'pending' | 'verified' | 'identity_changed'>('pending');
const myPublicCode = ref<string | null>(null);
const bilateralCode = ref<string | null>(null);
const qrPayloadB64 = ref<string | null>(null);
const scannedPayload = ref('');

const statusLabel = computed(() => {
	if (status.value === 'verified') return i18n.ts._heartlink.statusVerified;
	if (status.value === 'identity_changed') return i18n.ts._heartlink.statusIdentityChanged;
	return i18n.ts._heartlink.statusPending;
});

async function load() {
	loading.value = true;
	problem.value = '';
	try {
		await heartlinkRuntime.unlock($i.id);
		const info = await heartlinkRuntime.getVerifiedContactInfo(props.peer.id);
		status.value = info.status;
		myPublicCode.value = info.myPublicCode;
		bilateralCode.value = info.bilateralCode;
		qrPayloadB64.value = info.qrBytes ? toBase64Url(info.qrBytes) : null;
	} catch (error) {
		problem.value = error instanceof Error && error.message === 'UPGRADE_REQUIRED' ? i18n.ts._heartlink.readonlyPeerNotUpgraded : heartlinkError(error);
	} finally {
		loading.value = false;
	}
}

onMounted(load);

function copyCode(value: string) {
	copyToClipboard(value);
	os.alert({
		type: 'success',
		text: i18n.ts._heartlink.codeCopied,
	});
}

async function verifyPayload() {
	try {
		const raw = fromBase64Url(scannedPayload.value.trim());
		const updated = await heartlinkRuntime.verifyAndPersistContactQr(props.peer.id, raw);
		status.value = updated.status;
		if (updated.status === 'verified') {
			os.alert({
				type: 'success',
				text: i18n.ts._heartlink.qrVerifySuccess,
			});
		} else {
			os.alert({
				type: 'error',
				text: i18n.ts._heartlink.qrVerifyFailed,
			});
		}
	} catch {
		os.alert({
			type: 'error',
			text: i18n.ts._heartlink.qrVerifyFailed,
		});
	}
}

function close() {
	modal.value?.close();
}
</script>

<style lang="scss" module>
.root {
	position: relative;
	margin: auto;
	width: min(480px, calc(100vw - 32px));
	max-height: calc(100dvh - 64px);
	overflow-y: auto;
	overflow-wrap: anywhere;
	padding: 24px;
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	box-sizing: border-box;
}

.header {
	display: flex;
	align-items: center;
	gap: 12px;
}

.avatar {
	width: 44px;
	height: 44px;
	flex-shrink: 0;
}

.peerMeta {
	min-width: 0;
}

.title {
	font-weight: 700;
	font-size: 1.05em;
}

.peerName {
	font-size: 0.88em;
	opacity: 0.8;
}

.description {
	margin: 0;
	font-size: 0.88em;
	opacity: 0.82;
	line-height: 1.5;
}

.codeCard {
	padding: 12px;
	border-radius: var(--MI-radius-sm);
	background: var(--MI_THEME-bg);
	border: 1px solid var(--MI_THEME-divider);
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.codeLabel {
	font-size: 0.82em;
	font-weight: 600;
	opacity: 0.8;
}

.codeValue {
	font-size: 0.9em;
	letter-spacing: 0.04em;
	word-break: break-all;
	padding: 8px;
	border-radius: 6px;
	background: var(--MI_THEME-panel);
}

.verifyBox {
	display: flex;
	flex-direction: column;
}

.footer {
	display: flex;
	justify-content: flex-end;
}
</style>

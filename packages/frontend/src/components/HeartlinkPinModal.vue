<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModal ref="modal" :preferType="'dialog'" @click="cancel" @closed="emit('closed')">
	<div :class="$style.root" class="_gaps">
		<div :class="$style.header">
			<div :class="$style.iconBadge">
				<i class="ti ti-shield-lock"></i>
			</div>
			<h2 :class="$style.title">{{ titleText }}</h2>
			<p :class="$style.description">{{ descriptionText }}</p>
		</div>

		<div v-if="recoveryCode" :class="$style.recoveryBox" class="_gaps_s">
			<div :class="$style.recoveryTitle">{{ i18n.ts._heartlink.recoveryCodeTitle }}</div>
			<p :class="$style.description">{{ i18n.ts._heartlink.recoveryCodeDescription }}</p>
			<code :class="$style.recoveryCode" class="_selectable">{{ recoveryCode }}</code>
			<div class="_buttons">
				<MkButton small @click="copyRecoveryCode">
					<i class="ti ti-copy"></i> {{ i18n.ts._heartlink.copyRecoveryCode }}
				</MkButton>
				<MkButton primary small @click="finishWithRecoveryCode">
					{{ i18n.ts._heartlink.recoveryCodeAck }}
				</MkButton>
			</div>
		</div>

		<template v-else>
			<div :class="$style.form" class="_gaps_s">
				<MkInfo v-if="activeMode === 'reset'" warn>{{ i18n.ts._heartlink.pinResetWarning }}</MkInfo>

				<MkInput
					v-model="pin"
					type="password"
					:inputmode="useRecoveryCode ? 'text' : 'numeric'"
					autocomplete="one-time-code"
					:maxlength="useRecoveryCode ? 64 : 6"
					:disabled="submitting"
					:placeholder="useRecoveryCode ? i18n.ts._heartlink.recoveryCodePlaceholder : i18n.ts._heartlink.pinPlaceholder"
					@enter="onPrimaryEnter"
				>
					<template #prefix><i class="ti ti-key"></i></template>
				</MkInput>

				<div v-if="activeMode === 'unlock'" class="_buttons">
					<MkButton
						small
						:disabled="submitting"
						@click="toggleRecoveryCode"
					>
						{{ useRecoveryCode ? i18n.ts._heartlink.usePinCode : i18n.ts._heartlink.useRecoveryCode }}
					</MkButton>
					<MkButton
						small
						danger
						:disabled="submitting"
						@click="startReset"
					>
						{{ i18n.ts._heartlink.forgotPinReset }}
					</MkButton>
				</div>

				<MkInput
					v-if="requiresConfirm"
					v-model="confirmPin"
					type="password"
					inputmode="numeric"
					autocomplete="one-time-code"
					:maxlength="6"
					:disabled="submitting"
					:placeholder="i18n.ts._heartlink.pinConfirmPlaceholder"
				>
					<template #prefix><i class="ti ti-checks"></i></template>
				</MkInput>

				<MkInput
					v-if="requiresPassword"
					v-model="password"
					type="password"
					autocomplete="current-password"
					:disabled="submitting"
					:placeholder="i18n.ts._heartlink.accountPasswordPlaceholder"
					@enter="submit"
				>
					<template #prefix><i class="ti ti-lock"></i></template>
				</MkInput>

				<MkInput
					v-if="requiresPassword && $i.twoFactorEnabled"
					v-model="totpToken"
					type="text"
					inputmode="numeric"
					autocomplete="one-time-code"
					:disabled="submitting"
					:placeholder="i18n.ts._heartlink.totpPlaceholder"
					@enter="submit"
				>
					<template #prefix><i class="ti ti-device-mobile-check"></i></template>
				</MkInput>

				<MkInfo v-if="errorMessage" warn>{{ errorMessage }}</MkInfo>
			</div>

			<div :class="$style.actions" class="_buttons">
				<MkButton v-if="!mandatory" :disabled="submitting" @click="cancel">{{ i18n.ts.cancel }}</MkButton>
				<MkButton :primary="activeMode !== 'reset'" :danger="activeMode === 'reset'" :wait="submitting" :disabled="!canSubmit" @click="submit">
					{{ submitText }}
				</MkButton>
			</div>
		</template>
	</div>
</MkModal>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, ref, useTemplateRef } from 'vue';
import MkModal from '@/components/MkModal.vue';
import MkInput from '@/components/MkInput.vue';
import MkButton from '@/components/MkButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { ensureSignin } from '@/i.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

type PinModalMode = 'setup' | 'unlock' | 'rotate' | 'reset';

const props = defineProps<{
	mode: PinModalMode;
	mandatory?: boolean;
}>();

const emit = defineEmits<{
	(ev: 'done'): void;
	(ev: 'canceled'): void;
	(ev: 'closed'): void;
}>();

const $i = ensureSignin();
const modal = useTemplateRef('modal');
const activeMode = ref<PinModalMode>(props.mode);
const pin = ref('');
const confirmPin = ref('');
const password = ref('');
const totpToken = ref('');
const submitting = ref(false);
const useRecoveryCode = ref(false);
const errorMessage = ref<string | null>(null);
const recoveryCode = ref<string | null>(null);

const requiresConfirm = computed(() => activeMode.value === 'setup' || activeMode.value === 'rotate' || activeMode.value === 'reset');
const requiresPassword = computed(() => activeMode.value === 'setup' || activeMode.value === 'rotate' || activeMode.value === 'reset');

const titleText = computed(() => {
	if (activeMode.value === 'setup') return i18n.ts._heartlink.pinSetupTitle;
	if (activeMode.value === 'rotate') return i18n.ts._heartlink.pinRotateTitle;
	if (activeMode.value === 'reset') return i18n.ts._heartlink.pinResetTitle;
	return i18n.ts._heartlink.pinUnlockTitle;
});

const descriptionText = computed(() => {
	if (activeMode.value === 'setup') return i18n.ts._heartlink.pinSetupDescription;
	if (activeMode.value === 'rotate') return i18n.ts._heartlink.pinRotateDescription;
	if (activeMode.value === 'reset') return i18n.ts._heartlink.pinResetDescription;
	return i18n.ts._heartlink.pinUnlockDescription;
});

const submitText = computed(() => {
	if (submitting.value) return i18n.ts._heartlink.pinProcessing;
	if (activeMode.value === 'setup') return i18n.ts._heartlink.pinSubmitSetup;
	if (activeMode.value === 'rotate') return i18n.ts._heartlink.pinSubmitRotate;
	if (activeMode.value === 'reset') return i18n.ts._heartlink.pinSubmitReset;
	return i18n.ts._heartlink.pinSubmitUnlock;
});

const pinValid = computed(() => {
	if (activeMode.value === 'unlock' && useRecoveryCode.value) return /^[A-Za-z0-9_-]{43}$/.test(pin.value.trim());
	return /^\d{6}$/.test(pin.value);
});
const canSubmit = computed(() => {
	if (submitting.value || !pinValid.value) return false;
	if (requiresPassword.value && password.value.length === 0) return false;
	if (requiresPassword.value && $i.twoFactorEnabled && totpToken.value.trim().length === 0) return false;
	if (requiresConfirm.value && pin.value !== confirmPin.value) return false;
	return true;
});

function toggleRecoveryCode() {
	useRecoveryCode.value = !useRecoveryCode.value;
	pin.value = '';
	errorMessage.value = null;
}

async function startReset() {
	const { canceled } = await os.confirm({
		type: 'warning',
		title: i18n.ts._heartlink.pinResetConfirmTitle,
		text: i18n.ts._heartlink.pinResetConfirmText,
	});
	if (canceled) return;
	useRecoveryCode.value = false;
	clearSecrets(true);
	errorMessage.value = null;
	activeMode.value = 'reset';
}

function mapErrorCode(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	if (msg.includes('PIN_LOCKED')) return i18n.ts._heartlink.pinLocked;
	if (msg.includes('PIN_UNAVAILABLE') || msg.includes('VAULT_UNCONFIGURED')) return i18n.ts._heartlink.pinUnavailable;
	if (msg.includes('STORAGE_UNAVAILABLE')) return i18n.ts._heartlink.pinStorageUnavailable;
	if (msg.includes('NETWORK_ERROR')) return i18n.ts._heartlink.pinNetworkError;
	if (msg.includes('PASSWORD_REQUIRED') || msg.includes('INCORRECT_PASSWORD') || msg.includes('HEARTLINK_ACCESS_DENIED')) {
		return i18n.ts._heartlink.pinAuthFailed;
	}
	const remainingMatch = /PIN_WRONG:(\d+)/.exec(msg);
	if (remainingMatch) {
		return i18n.tsx._heartlink.pinWrongRemaining({ remaining: remainingMatch[1] });
	}
	return activeMode.value === 'unlock' ? i18n.ts._heartlink.pinWrong : i18n.ts._heartlink.pinUnavailable;
}

function onPrimaryEnter() {
	if (canSubmit.value) void submit();
}

function copyRecoveryCode() {
	if (!recoveryCode.value) return;
	copyToClipboard(recoveryCode.value);
	os.success();
}

function clearSecrets(includeRecoveryCode = true) {
	pin.value = '';
	confirmPin.value = '';
	password.value = '';
	totpToken.value = '';
	if (includeRecoveryCode) recoveryCode.value = null;
}

function finishWithRecoveryCode() {
	clearSecrets(true);
	emit('done');
	modal.value?.close();
}

onBeforeUnmount(() => {
	clearSecrets(true);
});

async function submit() {
	errorMessage.value = null;
	if (!pinValid.value) {
		errorMessage.value = i18n.ts._heartlink.pinFormatError;
		return;
	}
	if (requiresConfirm.value && pin.value !== confirmPin.value) {
		errorMessage.value = i18n.ts._heartlink.pinMismatch;
		return;
	}

	submitting.value = true;
	try {
		await heartlinkRuntime.unlock($i.id);
		const token = totpToken.value.trim() || undefined;

		if (activeMode.value === 'setup' || activeMode.value === 'reset') {
			const res = await heartlinkRuntime.completeOnboardingWithPin({
				pin: pin.value,
				password: password.value,
				token,
				...(activeMode.value === 'reset' ? { reset: true } : {}),
			});
			if (res.recoveryCode) {
				clearSecrets(false);
				recoveryCode.value = res.recoveryCode;
				return;
			}
		} else if (activeMode.value === 'rotate') {
			const res = await heartlinkRuntime.rotatePinWithCurrentDevice({
				pin: pin.value,
				password: password.value,
				token,
			});
			if (res.recoveryCode) {
				clearSecrets(false);
				recoveryCode.value = res.recoveryCode;
				return;
			}
		} else {
			await heartlinkRuntime.recoverDeviceWithPin({
				pin: useRecoveryCode.value ? pin.value.trim() : pin.value,
			});
		}

		clearSecrets(true);
		emit('done');
		modal.value?.close();
	} catch (err) {
		errorMessage.value = mapErrorCode(err);
	} finally {
		submitting.value = false;
	}
}

function cancel() {
	if (props.mandatory || submitting.value) return;
	emit('canceled');
	modal.value?.close();
}
</script>

<style lang="scss" module>
.root {
	position: relative;
	margin: auto;
	width: min(420px, calc(100vw - 32px));
	padding: 24px;
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	box-sizing: border-box;
}

.header {
	text-align: center;
}

.iconBadge {
	width: 44px;
	height: 44px;
	margin: 0 auto 10px;
	border-radius: 50%;
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 22px;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
}

.title {
	margin: 0 0 6px;
	font-size: 1.05em;
	font-weight: 700;
}

.description {
	margin: 0;
	font-size: 0.88em;
	opacity: 0.8;
	line-height: 1.5;
}

.form {
	display: flex;
	flex-direction: column;
}

.recoveryBox {
	padding: 12px;
	border-radius: var(--MI-radius-sm);
	background: var(--MI_THEME-bg);
	border: 1px solid var(--MI_THEME-divider);
}

.recoveryTitle {
	font-size: 0.85em;
	font-weight: 600;
}

.recoveryCode {
	display: block;
	word-break: break-all;
	font-size: 0.82em;
	padding: 8px;
	border-radius: 6px;
	background: var(--MI_THEME-panel);
}

.actions {
	justify-content: flex-end;
}
</style>

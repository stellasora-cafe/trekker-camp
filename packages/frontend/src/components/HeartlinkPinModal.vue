<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModal ref="modal" preferType="dialog" style="--MI-modalBgFilter: none" @click="cancel" @esc="cancel" @closed="emit('closed')">
	<div :class="$style.root" class="_gaps" role="dialog" aria-modal="true" :aria-label="titleText" :aria-busy="submitting">
		<div ref="content" :class="$style.content" class="_gaps">
			<div :class="$style.header">
				<div :class="$style.iconBadge">
					<i class="ti ti-shield-lock"></i>
				</div>
				<h2 :class="$style.title">{{ titleText }}</h2>
				<p :class="$style.description">{{ resuming ? (activeMode === 'unlock' ? i18n.ts._heartlink.recoveryResume : i18n.ts._heartlink.pinResume) : descriptionText }}</p>
			</div>

			<div v-if="recoveryCode" :class="$style.recoveryBox" class="_gaps_s">
				<div :class="$style.recoveryTitle">{{ i18n.ts._heartlink.recoveryCodeTitle }}</div>
				<p :class="$style.description">{{ i18n.ts._heartlink.recoveryCodeDescription }}</p>
				<code :class="$style.recoveryCode" class="_selectable">{{ recoveryCode }}</code>
				<div class="_buttons">
					<MkButton small @click="copyRecoveryCode">
						<i class="ti ti-copy"></i> {{ i18n.ts._heartlink.copyRecoveryCode }}
					</MkButton>
					<MkButton primary small @click="finish">
						{{ i18n.ts._heartlink.recoveryCodeAck }}
					</MkButton>
				</div>
			</div>

			<template v-else>
				<div :class="$style.form" class="_gaps_s">
					<MkInfo v-if="activeMode === 'reset'" warn>{{ i18n.ts._heartlink.pinResetWarning }}</MkInfo>

					<MkInput
						v-if="!resuming"
						v-model="pin"
						type="password"
						:inputmode="useRecoveryCode ? 'text' : 'numeric'"
						autocomplete="one-time-code"
						:maxlength="useRecoveryCode ? 64 : 6"
						:disabled="submitting"
						:placeholder="useRecoveryCode ? i18n.ts._heartlink.recoveryCodePlaceholder : i18n.ts._heartlink.pinPlaceholder"
						:inputLabel="useRecoveryCode ? i18n.ts._heartlink.recoveryCodePlaceholder : i18n.ts._heartlink.pinPlaceholder"
						@enter="onPrimaryEnter"
					>
						<template #prefix><i class="ti ti-key"></i></template>
					</MkInput>

					<div v-if="activeMode === 'unlock' && !resuming" class="_buttons">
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
						:inputLabel="i18n.ts._heartlink.pinConfirmPlaceholder"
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
						:inputLabel="i18n.ts._heartlink.accountPasswordPlaceholder"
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
						:inputLabel="i18n.ts._heartlink.totpPlaceholder"
						@enter="submit"
					>
						<template #prefix><i class="ti ti-device-mobile-check"></i></template>
					</MkInput>

					<div v-if="submitting" role="status" :class="$style.description">{{ i18n.ts._heartlink.pinProcessing }}</div>
					<MkInfo v-else-if="errorMessage || validationMessage" role="alert" warn>{{ errorMessage || validationMessage }}</MkInfo>
				</div>
			</template>
		</div>
		<div v-if="!recoveryCode" :class="$style.actions" class="_buttons">
			<MkButton v-if="!mandatory" :disabled="submitting" @click="cancel">{{ i18n.ts.cancel }}</MkButton>
			<MkButton :primary="activeMode !== 'reset'" :danger="activeMode === 'reset'" :wait="submitting" :disabled="!canSubmit" @click="submit">
				{{ submitText }}
			</MkButton>
		</div>
	</div>
</MkModal>
</template>

<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import MkModal from '@/components/MkModal.vue';
import MkInput from '@/components/MkInput.vue';
import MkButton from '@/components/MkButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { ensureSignin } from '@/i.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { heartlinkError } from '@/utility/heartlink/access.js';
import type { PinMode } from '@/utility/heartlink/access.js';

const props = defineProps<{
	mode: PinMode;
	mandatory?: boolean;
}>();

const emit = defineEmits<{
	(ev: 'done', mode: PinMode): void;
	(ev: 'canceled'): void;
	(ev: 'closed'): void;
}>();

const $i = ensureSignin();
const modal = useTemplateRef('modal');
const content = useTemplateRef('content');
const activeMode = ref<PinMode>(props.mode);
const resuming = ref(heartlinkRuntime.state.pinPrepared && heartlinkRuntime.state.pendingAction === props.mode);
const pin = ref('');
const confirmPin = ref('');
const password = ref('');
const totpToken = ref('');
const submitting = ref(false);
const useRecoveryCode = ref(false);
const errorMessage = ref<string | null>(null);
const recoveryCode = ref<string | null>(null);

const requiresPassword = computed(() => activeMode.value !== 'unlock');
const requiresConfirm = computed(() => requiresPassword.value && !resuming.value);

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
	if (resuming.value) return i18n.ts._heartlink.pinResumeSubmit;
	if (activeMode.value === 'setup') return i18n.ts._heartlink.pinSubmitSetup;
	if (activeMode.value === 'rotate') return i18n.ts._heartlink.pinSubmitRotate;
	if (activeMode.value === 'reset') return i18n.ts._heartlink.pinSubmitReset;
	return i18n.ts._heartlink.pinSubmitUnlock;
});

const pinValid = computed(() => {
	if (resuming.value) return true;
	if (activeMode.value === 'unlock' && useRecoveryCode.value) return /^[A-Za-z0-9_-]{43}$/.test(pin.value.trim());
	return /^\d{6}$/.test(pin.value);
});
const validationMessage = computed(() => {
	if (resuming.value || useRecoveryCode.value) return null;
	if (/\D/.test(pin.value) || /\D/.test(confirmPin.value)) return i18n.ts._heartlink.pinFormatError;
	if (requiresConfirm.value && confirmPin.value.length === 6 && pin.value !== confirmPin.value) return i18n.ts._heartlink.pinMismatch;
	return null;
});
watch(activeMode, (mode, _, onCleanup) => {
	if (resuming.value) return;
	heartlinkRuntime.preparePin(mode);
	onCleanup(() => heartlinkRuntime.clearPinPreparation());
}, { immediate: true });

watch(pin, (value, _, onCleanup) => {
	if (activeMode.value === 'unlock' || resuming.value || !/^\d{6}$/.test(value)) return;
	const controller = new AbortController();
	void heartlinkRuntime.call('prepareRegistration', [value], { signal: controller.signal, priority: 'visible' }).catch(() => {});
	onCleanup(() => controller.abort());
});

watch([pin, confirmPin, password, totpToken], () => { errorMessage.value = null; });
watch(errorMessage, error => {
	if (error && content.value) content.value.scrollTop = content.value.scrollHeight;
}, { flush: 'post' });
watch(content, (panel, _, onCleanup) => {
	if (!panel) return;
	const observer = new ResizeObserver(() => {
		const field = window.document.activeElement;
		if (field instanceof HTMLInputElement && panel.contains(field)) field.scrollIntoView({ block: 'nearest' });
	});
	observer.observe(panel);
	onCleanup(() => observer.disconnect());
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
	if (msg === 'PIN_COOLDOWN') return i18n.ts._heartlink.pinCooldown;
	if (msg.includes('PIN_LOCKED')) return i18n.ts._heartlink.pinLocked;
	if (msg === 'PIN_REQUIRED') return i18n.ts._heartlink.pinRequired;
	if (msg === 'RECOVERY_CODE_REQUIRED') return i18n.ts._heartlink.recoveryRequired;
	if (msg.includes('PASSWORD_REQUIRED') || msg.includes('INCORRECT_PASSWORD') || (requiresPassword.value && msg.includes('HEARTLINK_ACCESS_DENIED'))) {
		return i18n.ts._heartlink.pinAuthFailed;
	}
	const remainingMatch = /PIN_WRONG:(\d+)/.exec(msg);
	if (remainingMatch) {
		return i18n.tsx._heartlink.pinWrongRemaining({ remaining: remainingMatch[1] });
	}
	if (msg === 'PIN_WRONG') return i18n.ts._heartlink.pinWrong;
	return heartlinkError(err);
}

function onPrimaryEnter() {
	if (canSubmit.value) void submit();
}

async function copyRecoveryCode() {
	if (!recoveryCode.value) return;
	try {
		await navigator.clipboard.writeText(recoveryCode.value);
		os.success();
	} catch {
		os.alert({ type: 'error', text: i18n.ts._heartlink.copyRecoveryFailed });
	}
}

function clearSecrets(includeRecoveryCode = true) {
	pin.value = '';
	confirmPin.value = '';
	password.value = '';
	totpToken.value = '';
	if (includeRecoveryCode) recoveryCode.value = null;
}

function finish() {
	if (finished) return;
	finished = true;
	clearSecrets(true);
	emit('done', activeMode.value);
	modal.value?.close();
}

let finished = false;

function syncDeviceState() {
	if (finished || submitting.value || recoveryCode.value) return;
	const state = heartlinkRuntime.state;
	if (state.userId !== $i.id) return;
	if (activeMode.value === 'rotate' && state.pendingAction === 'unlock') {
		clearSecrets();
		resuming.value = state.pinPrepared;
		activeMode.value = 'unlock';
	} else if (state.status === 'unlocked' && (activeMode.value === 'setup' || activeMode.value === 'unlock')) {
		finish();
	}
}

heartlinkRuntime.addEventListener('change', syncDeviceState);
onBeforeUnmount(() => {
	heartlinkRuntime.removeEventListener('change', syncDeviceState);
	clearSecrets(true);
});

async function submit() {
	syncDeviceState();
	if (finished || !canSubmit.value) return;
	errorMessage.value = null;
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

		finish();
	} catch (err) {
		if (err instanceof Error && err.message === 'HEARTLINK_CONFLICT' && heartlinkRuntime.state.pendingAction === 'unlock' && activeMode.value !== 'unlock') {
			clearSecrets(true);
			activeMode.value = 'unlock';
			await nextTick();
		}
		resuming.value = heartlinkRuntime.state.pinPrepared && heartlinkRuntime.state.pendingAction === activeMode.value;
		errorMessage.value = mapErrorCode(err);
		if (!resuming.value && err instanceof Error && (err.message.startsWith('PIN_WRONG') || err.message === 'PIN_COOLDOWN' || err.message === 'HEARTLINK_ACCESS_DENIED')) {
			heartlinkRuntime.preparePin(activeMode.value);
		}
	} finally {
		submitting.value = false;
		syncDeviceState();
	}
}

function cancel() {
	if (finished || props.mandatory || submitting.value || recoveryCode.value) return;
	finished = true;
	emit('canceled');
	modal.value?.close();
}
</script>

<style lang="scss" module>
.root {
	position: relative;
	display: flex;
	flex-direction: column;
	margin: auto;
	width: min(420px, calc(100vw - 32px));
	max-height: calc(100dvh - 64px);
	padding: 24px;
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	box-sizing: border-box;

	@media (max-width: 500px), (max-height: 520px) {
		padding: 16px;
	}

	@media (max-width: 500px) {
		max-height: calc(100dvh - 32px);
	}

	@media (max-height: 440px) {
		align-self: center;
		margin-block: 0;
		max-height: calc(100dvh - 32px);
		gap: 10px;
		padding: 12px 16px;

		.iconBadge {
			display: none;
		}
	}
}

.content {
	min-height: 0;
	overflow-y: auto;
	overscroll-behavior: contain;
	padding: 3px;
	margin: -3px;

	@media (max-height: 440px) {
		gap: 10px;
	}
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
	flex: none;
	justify-content: flex-end;
	flex-wrap: wrap;
}
</style>

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<SearchMarker path="/settings/security" :label="i18n.ts.security" :keywords="['security']" icon="ti ti-lock" :inlining="['2fa']">
	<div class="_gaps_m">
		<MkFeatureBanner icon="/fluent-emoji/1f510.png" color="#ffbf00">
			<SearchText>{{ i18n.ts._settings.securityBanner }}</SearchText>
		</MkFeatureBanner>

		<SearchMarker :keywords="['password']">
			<FormSection first>
				<template #label><SearchLabel>{{ i18n.ts.password }}</SearchLabel></template>

				<SearchMarker>
					<MkButton primary @click="change()">
						<SearchLabel>{{ i18n.ts.changePassword }}</SearchLabel>
					</MkButton>
				</SearchMarker>
			</FormSection>
		</SearchMarker>

		<X2fa/>

		<SearchMarker :keywords="['heartlink', 'pin', 'chat', 'e2ee', '加密', '心链']">
			<FormSection>
				<template #label><SearchLabel>{{ i18n.ts._heartlink.securitySectionTitle }}</SearchLabel></template>
				<FormSlot>
					<div class="_buttons">
						<MkLoading v-if="access === 'checking'"/>
						<MkButton v-else-if="access === 'failed'" @click="refresh">{{ i18n.ts.retry }}</MkButton>
						<MkButton v-else-if="access === 'reset'" danger @click="openHeartlinkModal('reset')">{{ i18n.ts._heartlink.pinResumeReset }}</MkButton>
						<MkButton v-else-if="access === 'unlocked'" primary @click="openHeartlinkModal('rotate')">
							<i class="ti ti-key"></i> <SearchLabel>{{ i18n.ts._heartlink.securityRotatePin }}</SearchLabel>
						</MkButton>
						<MkButton v-else-if="access === 'unlock'" primary @click="openHeartlinkModal('unlock')">
							<i class="ti ti-lock-open"></i> <SearchLabel>{{ i18n.ts._heartlink.readonlyUnlockNow }}</SearchLabel>
						</MkButton>
						<MkButton v-else primary @click="openHeartlinkModal('setup')">
							<i class="ti ti-shield-lock"></i> <SearchLabel>{{ i18n.ts._heartlink.readonlySetupNow }}</SearchLabel>
						</MkButton>
						<MkButton v-if="!pending && access === 'unlocked'" @click="renewHeartlinkInbox">
							<i class="ti ti-shield-check"></i> <SearchLabel>{{ i18n.ts._heartlink.checkInbox }}</SearchLabel>
						</MkButton>
						<MkButton v-if="!pending && (access === 'unlocked' || access === 'unlock')" danger @click="confirmResetHeartlink">
							<i class="ti ti-alert-triangle"></i> <SearchLabel>{{ i18n.ts._heartlink.forgotPinReset }}</SearchLabel>
						</MkButton>
					</div>
					<template #caption>
						<div>{{ heartlinkStatusCaption }}</div>
						<div>{{ i18n.ts._heartlink.securitySectionDescription }}</div>
					</template>
				</FormSlot>
			</FormSection>
		</SearchMarker>

		<SearchMarker :keywords="['signin', 'login', 'history', 'log']">
			<FormSection>
				<template #label><SearchLabel>{{ i18n.ts.signinHistory }}</SearchLabel></template>
				<MkPagination :paginator="paginator" withControl :forceDisableInfiniteScroll="true">
					<template #default="{items}">
						<div>
							<div v-for="item in items" :key="item.id" v-panel class="timnmucd">
								<header>
									<i v-if="item.success" class="ti ti-check icon succ"></i>
									<i v-else class="ti ti-circle-x icon fail"></i>
									<code class="ip _monospace">{{ item.ip }}</code>
									<MkTime :time="item.createdAt" class="time"/>
								</header>
							</div>
						</div>
					</template>
				</MkPagination>
			</FormSection>
		</SearchMarker>

		<SearchMarker :keywords="['regenerate', 'refresh', 'reset', 'token']">
			<FormSection>
				<FormSlot>
					<MkButton danger @click="regenerateToken"><i class="ti ti-refresh"></i> <SearchLabel>{{ i18n.ts.regenerateLoginToken }}</SearchLabel></MkButton>
					<template #caption>{{ i18n.ts.regenerateLoginTokenDescription }}</template>
				</FormSlot>
			</FormSection>
		</SearchMarker>
	</div>
</SearchMarker>
</template>

<script lang="ts" setup>
import { computed, markRaw, watch } from 'vue';
import X2fa from './2fa.vue';
import FormSection from '@/components/form/section.vue';
import FormSlot from '@/components/form/slot.vue';
import MkButton from '@/components/MkButton.vue';
import MkPagination from '@/components/MkPagination.vue';
import * as os from '@/os.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { openHeartlinkDialog, renewHeartlinkInbox, useHeartlinkAccess } from '@/utility/heartlink/access.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import type { PinMode } from '@/utility/heartlink/access.js';
import { i18n } from '@/i18n.js';
import { cloudBackup } from '@/preferences/utility.js';
import { signout } from '@/signout.js';
import { store } from '@/store.js';
import { definePage } from '@/page.js';
import MkFeatureBanner from '@/components/MkFeatureBanner.vue';
import { Paginator } from '@/utility/paginator.js';

const $i = ensureSignin();

const paginator = markRaw(new Paginator('i/signin-history', {
	limit: 5,
}));

const { access, pending, problem, refresh } = useHeartlinkAccess($i.id);
watch(access, (mode, previous) => {
	if (mode === 'setup' || mode === 'unlock') heartlinkRuntime.preparePin(mode);
	if (previous === 'checking' && mode === 'unlocked' && !pending.value) heartlinkRuntime.preparePin('rotate');
});
const heartlinkStatusCaption = computed(() => {
	switch (access.value) {
		case 'checking': return i18n.ts.loading;
		case 'failed': return problem.value;
		case 'reset': return i18n.ts._heartlink.pinResetWarning;
		case 'unlocked': return i18n.ts._heartlink.securityStatusUnlocked;
		case 'unlock': return i18n.ts._heartlink.securityStatusLocked;
		case 'setup': return i18n.ts._heartlink.securityStatusNotSetup;
	}
});

async function openHeartlinkModal(mode: PinMode) {
	const completed = await openHeartlinkDialog($i.id, mode);
	if (!completed) return;
	if (completed === 'rotate') {
		os.alert({ type: 'success', text: i18n.ts._heartlink.securityRotateSuccess });
	} else if (completed === 'reset') {
		os.alert({ type: 'success', text: i18n.ts._heartlink.securityResetSuccess });
	} else {
		os.success();
	}
}

async function confirmResetHeartlink() {
	heartlinkRuntime.preparePin('reset');
	const { canceled } = await os.confirm({
		type: 'warning',
		title: i18n.ts._heartlink.pinResetConfirmTitle,
		text: i18n.ts._heartlink.pinResetConfirmText,
	});
	if (canceled) {
		heartlinkRuntime.clearPinPreparation();
		if (access.value === 'unlock') heartlinkRuntime.preparePin('unlock');
		return;
	}
	await openHeartlinkModal('reset');
}

async function change() {
	const { canceled: canceled2, result: newPassword } = await os.inputText({
		title: i18n.ts.newPassword,
		type: 'password',
		autocomplete: 'new-password',
	});
	if (canceled2 || newPassword == null) return;

	const { canceled: canceled3, result: newPassword2 } = await os.inputText({
		title: i18n.ts.newPasswordRetype,
		type: 'password',
		autocomplete: 'new-password',
	});
	if (canceled3 || newPassword2 == null) return;

	if (newPassword !== newPassword2) {
		os.alert({
			type: 'error',
			text: i18n.ts.retypedNotMatch,
		});
		return;
	}

	const auth = await os.authenticateDialog();
	if (auth.canceled) return;

	os.apiWithDialog('i/change-password', {
		currentPassword: auth.result.password,
		token: auth.result.token,
		newPassword,
	});
}

async function regenerateToken() {
	const auth = await os.authenticateDialog();
	if (auth.canceled) return;

	const hideWaiting = os.waiting();

	// トークンが消えるので先にバックアップを終わらせる
	if (store.s.enablePreferencesAutoCloudBackup) {
		try {
			await cloudBackup();
		} catch {
			// nop
		}
	}

	try {
		await misskeyApi('i/regenerate-token', {
			password: auth.result.password,
			token: auth.result.token,
		});

		await signout({ revoked: true, showWaiting: false });
	} catch (err) {
		hideWaiting();
		throw err;
	}
}

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => ({
	title: i18n.ts.security,
	icon: 'ti ti-lock',
}));
</script>

<style lang="scss" scoped>
.timnmucd {
	padding: 12px;

	&:first-child {
		border-top-left-radius: 6px;
		border-top-right-radius: 6px;
	}

	&:last-child {
		border-bottom-left-radius: 6px;
		border-bottom-right-radius: 6px;
	}

	&:not(:last-child) {
		border-bottom: solid 0.5px var(--MI_THEME-divider);
	}

	> header {
		display: flex;
		align-items: center;

		> .icon {
			width: 1em;
			margin-right: 0.75em;

			&.succ {
				color: var(--MI_THEME-success);
			}

			&.fail {
				color: var(--MI_THEME-error);
			}
		}

		> .ip {
			flex: 1;
			min-width: 0;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			margin-right: 12px;
		}

		> .time {
			margin-left: auto;
			opacity: 0.7;
		}
	}
}
</style>

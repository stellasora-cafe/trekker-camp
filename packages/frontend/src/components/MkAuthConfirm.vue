<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.wrapper">
	<Transition
		mode="out-in"
		:enterActiveClass="$style.transition_enterActive"
		:leaveActiveClass="$style.transition_leaveActive"
		:enterFromClass="$style.transition_enterFrom"
		:leaveToClass="$style.transition_leaveTo"

		:inert="_waiting"
	>
		<div v-if="phase === 'accountSelect'" key="accountSelect" :class="$style.root" class="_gaps">
			<div :class="$style.header" class="_gaps_s">
				<img v-if="localIcon && icon && !iconFailed" :class="$style.localIcon" :src="icon" :alt="name ?? ''" @error="iconFailed = true"/>
				<div v-else :class="$style.iconFallback">
					<i class="ti ti-user"></i>
				</div>
				<div :class="$style.headerText">{{ i18n.ts.pleaseSelectAccount }}</div>
			</div>
			<div>
				<div :class="$style.accountSelectorLabel">{{ i18n.ts.selectAccount }}</div>
				<div :class="$style.accountSelectorList">
					<template v-for="[id, user] in users">
						<input :id="'account-' + id" v-model="selectedUser" type="radio" name="accountSelector" :value="id" :class="$style.accountSelectorRadio"/>
						<label :for="'account-' + id" :class="$style.accountSelectorItem">
							<MkAvatar :user="user" :class="$style.accountSelectorAvatar"/>
							<div :class="$style.accountSelectorBody">
								<MkUserName :user="user" :class="$style.accountSelectorName"/>
								<MkAcct :user="user" :class="$style.accountSelectorAcct"/>
							</div>
						</label>
					</template>
					<button class="_button" :class="[$style.accountSelectorItem, $style.accountSelectorAddAccountRoot]" @click="clickAddAccount">
						<div :class="[$style.accountSelectorAvatar, $style.accountSelectorAddAccountAvatar]">
							<i class="ti ti-user-plus"></i>
						</div>
						<div :class="[$style.accountSelectorBody, $style.accountSelectorName]">{{ i18n.ts.addAccount }}</div>
					</button>
				</div>
			</div>
			<div v-if="accountsFailed" class="_gaps_s" role="status">
				<span>{{ i18n.ts.failedToFetchAccountInformation }}</span>
				<MkButton small :disabled="loadingAccounts" @click="init">{{ i18n.ts.retry }}</MkButton>
			</div>
			<div class="_buttonsCenter">
				<MkButton rounded gradate :disabled="selectedUser === null" @click="clickChooseAccount">{{ i18n.ts.continue }} <i class="ti ti-arrow-right"></i></MkButton>
			</div>
		</div>
		<div v-else-if="phase === 'consent'" key="consent" :class="$style.root" class="_gaps">
			<div :class="$style.header" class="_gaps_s">
				<img v-if="icon && !iconFailed" :class="localIcon ? $style.localIcon : $style.icon" :src="localIcon ? icon : getProxiedImageUrl(icon, 'preview')" alt="" @error="iconFailed = true"/>
				<div v-else :class="$style.iconFallback">
					<i class="ti ti-apps"></i>
				</div>
				<div :class="$style.headerText">{{ name ? i18n.tsx._auth.shareAccess({ name }) : i18n.ts._auth.shareAccessAsk }}</div>
			</div>
			<div v-if="permissions && permissions.length > 0" class="_gaps_s" :class="$style.permissionRoot">
				<div>{{ name ? i18n.tsx._auth.permission({ name }) : i18n.ts._auth.permissionAsk }}</div>
				<div :class="$style.permissionListWrapper">
					<ul :class="$style.permissionList">
						<li v-for="p in permissions" :key="p">{{ i18n.ts._permissions[p] }}</li>
					</ul>
				</div>
			</div>
			<div v-if="hasHeartlinkAgentScope" :class="$style.heartlinkNotice">
				<div :class="$style.heartlinkNoticeTitle">
					<i class="ti ti-shield-lock"></i> {{ i18n.ts._heartlink.agentOAuthNoticeTitle }}
				</div>
				<div :class="$style.heartlinkNoticeBody">{{ i18n.ts._heartlink.agentOAuthNoticeBody }}</div>
			</div>
			<slot name="consentAdditionalInfo"></slot>
			<div>
				<div :class="$style.accountSelectorLabel">
					{{ i18n.ts._auth.scopeUser }} <button class="_textButton" @click="clickBackToAccountSelect">{{ i18n.ts.switchAccount }}</button>
				</div>
				<div :class="$style.accountSelectorList">
					<div :class="[$style.accountSelectorItem, $style.static]">
						<MkAvatar :user="users.get(selectedUser!)!" :class="$style.accountSelectorAvatar"/>
						<div :class="$style.accountSelectorBody">
							<MkUserName :user="users.get(selectedUser!)!" :class="$style.accountSelectorName"/>
							<MkAcct :user="users.get(selectedUser!)!" :class="$style.accountSelectorAcct"/>
						</div>
					</div>
				</div>
			</div>
			<div class="_buttonsCenter">
				<MkButton rounded @click="clickCancel">{{ i18n.ts.reject }}</MkButton>
				<MkButton rounded gradate :disabled="unlocking" @click="clickAccept">{{ i18n.ts.accept }}</MkButton>
			</div>
		</div>
		<div v-else-if="phase === 'success'" key="success" :class="$style.root" class="_gaps_s">
			<div :class="$style.header" class="_gaps_s">
				<div :class="$style.iconFallback">
					<i class="ti ti-check"></i>
				</div>
				<div :class="$style.headerText">{{ i18n.ts._auth.accepted }}</div>
				<div :class="$style.headerTextSub">{{ i18n.ts._auth.pleaseGoBack }}</div>
			</div>
		</div>
		<div v-else-if="phase === 'denied'" key="denied" :class="$style.root" class="_gaps_s">
			<div :class="$style.header" class="_gaps_s">
				<div :class="$style.iconFallback">
					<i class="ti ti-x"></i>
				</div>
				<div :class="$style.headerText">{{ i18n.ts._auth.denied }}</div>
			</div>
		</div>
		<div v-else-if="phase === 'failed'" key="failed" :class="$style.root" class="_gaps_s">
			<div :class="$style.header" class="_gaps_s">
				<div :class="$style.iconFallback">
					<i class="ti ti-x"></i>
				</div>
				<div :class="$style.headerText">{{ i18n.ts.somethingHappened }}</div>
			</div>
		</div>
	</Transition>
	<div v-if="_waiting" :class="$style.waitingRoot">
		<MkLoading/>
	</div>
</div>
</template>

<script setup lang="ts">
import { ref, computed, onBeforeUnmount } from 'vue';
import * as Misskey from 'misskey-js';
import { host } from '@@/js/config.js';
import MkButton from '@/components/MkButton.vue';
import { $i } from '@/i.js';
import { getAccounts, getAccountWithSigninDialog, getAccountWithSignupDialog } from '@/accounts.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { getProxiedImageUrl } from '@/utility/media-proxy.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { ensureHeartlinkUnlocked } from '@/utility/heartlink/access.js';

const props = defineProps<{
	name?: string;
	icon?: string;
	/** Only server-pinned artwork may load directly before consent. */
	localIcon?: boolean;
	permissions?: (typeof Misskey.permissions[number])[];
	manualWaiting?: boolean;
	waitOnDeny?: boolean;
}>();

const emit = defineEmits<{
	(ev: 'accept', token: string): void;
	(ev: 'deny', token: string): void;
}>();

const iconFailed = ref(false);
const waiting = ref(false);
const loadingAccounts = ref(false);
const accountsFailed = ref(false);
const _waiting = computed(() => waiting.value || props.manualWaiting);
const hasHeartlinkAgentScope = computed(() =>
	(props.permissions as readonly string[] | undefined)?.some(p => p === 'heartlink:agent:read' || p === 'heartlink:agent:write') ?? false,
);
const phase = ref<'accountSelect' | 'consent' | 'success' | 'denied' | 'failed'>('accountSelect');

const selectedUser = ref<string | null>(null);
const unlocking = ref(false);
let decision = 0;

function cancelUnlock() {
	decision++;
	unlocking.value = false;
}

onBeforeUnmount(cancelUnlock);

const users = ref(new Map<string, Misskey.entities.UserDetailed & { token: string; }>());

async function init() {
	if (loadingAccounts.value) return;
	loadingAccounts.value = true;
	accountsFailed.value = false;

	if ($i) {
		users.value.set($i.id, $i);
	}

	try {
		const accounts = (await getAccounts()).filter(account => account.host === host && account.token && !users.value.has(account.id));
		await Promise.all(accounts.map(async account => {
			try {
				const user = await misskeyApi('users/show', { userId: account.id }, account.token);
				users.value.set(user.id, { ...user, token: account.token! });
			} catch (error) {
				const code = (error as { code?: string } | null)?.code;
				if (!['NO_SUCH_USER', 'AUTHENTICATION_FAILED', 'USER_IS_DELETED', 'YOUR_ACCOUNT_SUSPENDED', 'INVALID_PARAM'].includes(code ?? '')) {
					accountsFailed.value = true;
				}
			}
		}));
	} catch {
		accountsFailed.value = true;
	} finally {
		loadingAccounts.value = false;
	}
}

void init();

function clickAddAccount(ev: PointerEvent) {
	selectedUser.value = null;

	os.popupMenu([{
		text: i18n.ts.existingAccount,
		action: () => {
			getAccountWithSigninDialog().then(async (res) => {
				if (res != null) {
					os.success();
					await init();
					if (users.value.has(res.id)) {
						selectedUser.value = res.id;
					}
				}
			});
		},
	}, {
		text: i18n.ts.createAccount,
		action: () => {
			getAccountWithSignupDialog().then(async (res) => {
				if (res != null) {
					os.success();
					await init();
					if (users.value.has(res.id)) {
						selectedUser.value = res.id;
					}
				}
			});
		},
	}], ev.currentTarget ?? ev.target);
}

function clickChooseAccount() {
	if (selectedUser.value === null) return;

	phase.value = 'consent';
}

function clickBackToAccountSelect() {
	cancelUnlock();
	selectedUser.value = null;
	phase.value = 'accountSelect';
}

function clickCancel() {
	if (_waiting.value || selectedUser.value === null) return;
	cancelUnlock();

	const user = users.value.get(selectedUser.value)!;

	const token = user.token;

	if (props.waitOnDeny) {
		waiting.value = true;
	}
	emit('deny', token);
}

async function clickAccept() {
	if (_waiting.value || unlocking.value || phase.value !== 'consent' || selectedUser.value === null) return;

	const user = users.value.get(selectedUser.value)!;

	if (hasHeartlinkAgentScope.value) {
		if ($i?.id !== user.id) {
			await os.alert({ type: 'info', text: i18n.ts._heartlink.switchAccount });
			return;
		}
		const current = ++decision;
		unlocking.value = true;
		try {
			if (!await ensureHeartlinkUnlocked(user.id)) return;
			if (current !== decision || _waiting.value || phase.value !== 'consent' || selectedUser.value !== user.id || $i?.id !== user.id) return;
		} finally {
			if (current === decision) unlocking.value = false;
		}
	}

	const token = user.token;

	waiting.value = true;
	emit('accept', token);
}

function showUI(state: 'success' | 'denied' | 'failed') {
	cancelUnlock();
	phase.value = state;
	waiting.value = false;
}

defineExpose({
	showUI,
});
</script>

<style lang="scss" module>
.transition_enterActive,
.transition_leaveActive {
	transition: opacity 0.3s cubic-bezier(0,0,.35,1), transform 0.3s cubic-bezier(0,0,.35,1);
}
.transition_enterFrom {
	opacity: 0;
	transform: translateX(50px);
}
.transition_leaveTo {
	opacity: 0;
	transform: translateX(-50px);
}

.heartlinkNotice {
	padding: 12px 14px;
	border-radius: var(--MI-radius-sm);
	background: var(--MI_THEME-accentedBg);
	font-size: 0.85em;
	line-height: 1.5;
}

.heartlinkNoticeTitle {
	font-weight: 700;
	margin-bottom: 4px;
	display: flex;
	align-items: center;
	gap: 6px;
}

.heartlinkNoticeBody {
	opacity: 0.88;
}

.wrapper {
	overflow-x: hidden;
	overflow-x: clip;

	position: relative;
	width: 100%;
	height: 100%;
}

.waitingRoot {
	position: absolute;
	top: 0;
	left: 0;
	width: 100%;
	height: 100%;
	background-color: color-mix(in srgb, var(--MI_THEME-panel), transparent 50%);
	display: flex;
	justify-content: center;
	align-items: center;
	z-index: 1;
	cursor: wait;
}

.root {
	position: relative;
	box-sizing: border-box;
	width: 100%;
	padding: 48px 24px;
}

.header {
	margin: 0 auto;
	max-width: 320px;
}

.localIcon,
.icon,
.iconFallback {
	display: block;
	margin: 0 auto;
	width: 54px;
	height: 54px;
}

.localIcon,
.icon {
	object-fit: contain;
}

.icon {
	border-radius: 50%;
	border: 1px solid var(--MI_THEME-divider);
	background-color: #fff;
}

.iconFallback {
	border-radius: 50%;
	background-color: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
	text-align: center;
	line-height: 54px;
	font-size: 18px;
}

.headerText,
.headerTextSub {
	text-align: center;
	word-break: normal;
	word-break: auto-phrase;
}

.headerText {
	font-size: 16px;
	font-weight: 700;
}

.permissionRoot {
	padding: 16px;
	border-radius: var(--MI-radius);
	background-color: var(--MI_THEME-bg);
}

.permissionListWrapper {
	max-height: 350px;
	overflow-y: auto;
	padding: 12px;
	border-radius: var(--MI-radius);
	background-color: var(--MI_THEME-panel);
}

.permissionList {
	margin: 0 0 0 1.5em;
	padding: 0;
	font-size: 90%;
}

.accountSelectorLabel {
	font-size: 0.85em;
	opacity: 0.7;
	margin-bottom: 8px;
}

.accountSelectorList {
	border-radius: var(--MI-radius);
	border: 1px solid var(--MI_THEME-divider);
	overflow: hidden;
	overflow: clip;
}

.accountSelectorRadio {
	position: absolute;
	clip: rect(0, 0, 0, 0);
	pointer-events: none;

	&:focus-visible + .accountSelectorItem {
		outline: 2px solid var(--MI_THEME-accent);
		outline-offset: -4px;
	}

	&:checked:focus-visible + .accountSelectorItem {
		outline-color: #fff;
	}

	&:checked + .accountSelectorItem {
		background: var(--MI_THEME-accent);
		color: #fff;
	}
}

.accountSelectorItem {
	display: flex;
	align-items: center;
	padding: 8px;
	font-size: 14px;
	-webkit-tap-highlight-color: transparent;
	cursor: pointer;

	&:hover {
		background: var(--MI_THEME-buttonHoverBg);
	}

	&.static {
		cursor: unset;

		&:hover {
			background: none;
		}
	}
}

.accountSelectorAddAccountRoot {
	width: 100%;
}

.accountSelectorBody {
	padding: 0 8px;
	min-width: 0;
}

.accountSelectorAvatar {
	width: 45px;
	height: 45px;
}

.accountSelectorAddAccountAvatar {
	background-color: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
	font-size: 16px;
	line-height: 45px;
	text-align: center;
	border-radius: 50%;
}

.accountSelectorName {
	display: block;
	font-weight: bold;
}

.accountSelectorAcct {
	opacity: 0.5;
}
</style>

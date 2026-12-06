<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div class="_spacer" style="--MI_SPACER-w: 760px;">
		<div class="_gaps">
			<div v-if="!$i && !appealTicket" :class="$style.casePanel" class="_gaps_s">
				<MkInput v-model="suspendedUserId" :placeholder="i18n.ts._heartlink.appealAuthUserIdPlaceholder"/>
				<MkButton primary :disabled="!suspendedUserId.trim()" :wait="loading" @click="authenticateSuspended">
					{{ i18n.ts._heartlink.appealAuthSuspendedButton }}
				</MkButton>
			</div>

			<div v-else-if="loading">
				<MkLoading/>
			</div>

			<MkResult v-else-if="appeals.length === 0" type="empty">
				<template #text>{{ i18n.ts._heartlink.appealsEmpty }}</template>
			</MkResult>

			<template v-else>
				<div :class="$style.appealList" class="_gaps_s">
					<button
						v-for="item in appeals"
						:key="item.appealId"
						class="_button"
						:class="[$style.appealTab, selectedAppeal?.appealId === item.appealId ? $style.appealTabActive : null]"
						@click="selectAppeal(item.appealId)"
					>
						<span>#{{ item.reportId.slice(0, 8) }}</span>
						<span>{{ stateLabel(item.state) }}</span>
					</button>
				</div>

				<div v-if="selectedAppeal" :class="$style.casePanel" class="_gaps">
					<MkInfo>
						<div>{{ i18n.tsx._heartlink.appealWindowLabel({ min: String(selectedAppeal.allowedWindow[0]), max: String(selectedAppeal.allowedWindow[1]), maxItems: String(selectedAppeal.maxAppealMessages) }) }}</div>
						<div v-if="selectedAppeal.deadlineAt">{{ i18n.ts._heartlink.appealDeadlineLabel }}: <MkTime :time="selectedAppeal.deadlineAt"/></div>
					</MkInfo>

					<div :class="$style.sectionTitle">{{ i18n.ts._heartlink.appealSelectMessages }}</div>

					<div class="_gaps_s">
						<label
							v-for="msg in windowMessages"
							:key="msg.messageId"
							:class="$style.msgRow"
						>
							<input
								v-model="selectedIds"
								type="checkbox"
								:value="msg.messageId"
								:disabled="!selectedIds.includes(msg.messageId) && selectedIds.length >= selectedAppeal.maxAppealMessages"
							/>
							<div :class="$style.msgBody">
								<div :class="$style.msgMeta">
									<strong>#{{ msg.convSeq }}</strong>
									<span v-if="msg.fromUserId">{{ msg.fromUserId }}</span>
									<MkTime v-if="msg.serverCreatedAt" :time="msg.serverCreatedAt"/>
								</div>
								<div v-if="msg.deleted" :class="$style.deletedHint">{{ i18n.ts._heartlink.appealDeletedHasCopy }}</div>
							</div>
						</label>
					</div>

					<MkTextarea v-model="statement" :placeholder="i18n.ts._heartlink.appealStatementPlaceholder">
						<template #label>{{ i18n.ts._heartlink.appealStatementLabel }}</template>
					</MkTextarea>

					<MkButton
						primary
						full
						:wait="submitting"
						:disabled="selectedIds.length === 0 && statement.trim().length === 0"
						@click="submitAppeal"
					>
						{{ i18n.tsx._heartlink.appealConfirmDisclosure({ count: String(selectedIds.length) }) }}
					</MkButton>
				</div>
			</template>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import MkButton from '@/components/MkButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import MkInput from '@/components/MkInput.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { $i } from '@/i.js';
import { definePage } from '@/page.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

type AppealListItem = Awaited<ReturnType<typeof heartlinkRuntime.listAppeals>>[number];
type LoadedAppeal = Awaited<ReturnType<typeof heartlinkRuntime.loadAppealCase>>;

const props = defineProps<{
	appealId?: string;
}>();

const loading = ref(true);
const submitting = ref(false);
const suspendedUserId = ref('');
const appealTicket = ref<string | undefined>(undefined);
const appeals = ref<AppealListItem[]>([]);
const selectedAppeal = ref<LoadedAppeal['detail'] | null>(null);
const windowMessages = ref<LoadedAppeal['messages']>([]);
const selectedIds = ref<string[]>([]);
const statement = ref('');

async function loadAppeals(userId: string) {
	loading.value = true;
	try {
		await heartlinkRuntime.unlock(userId);
		const list = await heartlinkRuntime.listAppeals(appealTicket.value);
		appeals.value = list;
		const targetId = props.appealId ?? list[0]?.appealId;
		if (targetId) {
			await selectAppeal(targetId);
		}
	} finally {
		loading.value = false;
	}
}

async function authenticateSuspended() {
	const uid = suspendedUserId.value.trim();
	if (!uid) return;
	loading.value = true;
	try {
		await heartlinkRuntime.unlock(uid);
		const auth = await heartlinkRuntime.authenticateAppealSession(uid);
		appealTicket.value = auth.appealTicket;
		await loadAppeals(uid);
	} catch (err) {
		os.alert({ type: 'error', text: err instanceof Error ? err.message : i18n.ts.somethingHappened });
		loading.value = false;
	}
}

function stateLabel(state: string) {
	switch (state) {
		case 'open': return i18n.ts._heartlink.adminCaseStateOpen;
		case 'respondent_notified': return i18n.ts._heartlink.adminCaseStateNotified;
		case 'appeal_submitted': return i18n.ts._heartlink.adminCaseStateAppealSubmitted;
		case 'moderator_reviewing': return i18n.ts._heartlink.adminCaseStateReviewing;
		case 'moderator_supplement_requested': return i18n.ts._heartlink.adminCaseStateSupplementRequested;
		case 'resolved': return i18n.ts._heartlink.adminCaseStateResolved;
		default: return state;
	}
}

async function selectAppeal(appealId: string) {
	selectedIds.value = [];
	statement.value = '';
	const loaded = await heartlinkRuntime.loadAppealCase(appealId, appealTicket.value);
	selectedAppeal.value = loaded.detail;
	windowMessages.value = loaded.messages;
}

async function submitAppeal() {
	if (!selectedAppeal.value) return;
	submitting.value = true;
	try {
		await heartlinkRuntime.submitSignedAppeal({
			appealId: selectedAppeal.value.appealId,
			selectedMessageIds: selectedIds.value,
			statement: statement.value,
			ticket: appealTicket.value,
			expectedVersion: selectedAppeal.value.version,
		});
		os.alert({ type: 'success', text: i18n.ts._heartlink.appealSubmitSuccess });
		await selectAppeal(selectedAppeal.value.appealId);
	} catch (err) {
		const msg = err instanceof Error ? err.message : '';
		os.alert({
			type: 'error',
			text: msg.includes('tampered_rejected') ? i18n.ts._heartlink.appealTamperedRejected : (msg || i18n.ts.somethingHappened),
		});
	} finally {
		submitting.value = false;
	}
}

onMounted(() => {
	if ($i) {
		void loadAppeals($i.id);
	} else {
		loading.value = false;
	}
});

onBeforeUnmount(() => {
	appealTicket.value = undefined;
	selectedAppeal.value = null;
	windowMessages.value = [];
	if (!$i) {
		heartlinkRuntime.lock();
	}
});

definePage(() => ({
	title: i18n.ts._heartlink.appealsPageTitle,
	icon: 'ti ti-scale',
}));
</script>

<style lang="scss" module>
.appealList {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
}

.appealTab {
	display: inline-flex;
	gap: 8px;
	padding: 8px 14px;
	border-radius: var(--MI-radius-sm);
	border: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
}

.appealTabActive {
	border-color: var(--MI_THEME-accent);
	color: var(--MI_THEME-accent);
}

.casePanel {
	padding: 16px;
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-panel);
}

.sectionTitle {
	font-weight: 700;
	font-size: 0.95em;
}

.msgRow {
	display: flex;
	align-items: flex-start;
	gap: 10px;
	padding: 10px 12px;
	border-radius: var(--MI-radius-sm);
	border: 1px solid var(--MI_THEME-divider);
	cursor: pointer;
}

.msgBody {
	min-width: 0;
	flex: 1;
}

.msgMeta {
	display: flex;
	gap: 8px;
	font-size: 0.82em;
	opacity: 0.8;
	margin-bottom: 4px;
}

.msgText {
	white-space: pre-wrap;
	word-break: break-word;
}

.deletedHint {
	font-size: 0.82em;
	color: var(--MI_THEME-warn);
}
</style>

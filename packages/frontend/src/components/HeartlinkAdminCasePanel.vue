<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root" class="_gaps_s">
	<div :class="$style.topBar">
		<div :class="$style.titleRow">
			<i class="ti ti-shield-check"></i>
			<strong>{{ i18n.ts._heartlink.adminCaseTitle }}</strong>
		</div>
		<span v-if="evidence" :class="$style.stateBadge">{{ stateLabel }}</span>
	</div>

	<div v-if="loading">
		<MkLoading/>
	</div>

	<MkInfo v-else-if="loadError" warn>{{ loadError }}</MkInfo>

	<template v-else-if="evidence">
		<div :class="$style.metaRow">
			<span>{{ i18n.tsx._heartlink.adminCaseWindow({ min: String(evidence.allowedMinSeq), max: String(evidence.allowedMaxSeq) }) }}</span>
			<span v-if="evidence.stopReasons && evidence.stopReasons.length > 0">
				{{ i18n.ts._heartlink.adminStopReasonsLabel }}: {{ evidence.stopReasons.join(' / ') }}
			</span>
			<span v-if="evidence.deadlineAt">
				{{ i18n.ts._heartlink.appealDeadlineLabel }}: <MkTime :time="evidence.deadlineAt"/>
			</span>
		</div>

		<MkFolder v-if="evidence.statements && evidence.statements.length > 0" :defaultOpen="true">
			<template #icon><i class="ti ti-notes"></i></template>
			<template #label>{{ i18n.ts._heartlink.adminStatementsTitle }}</template>
			<div class="_gaps_s">
				<div v-for="(stmt, idx) in evidence.statements" :key="idx" :class="$style.statementRow">
					<span :class="$style.sourceBadge">
						{{ stmt.role === 'report' ? i18n.ts._heartlink.adminSourceReporter : i18n.ts._heartlink.adminSourceRespondent }}
					</span>
					<div :class="$style.messageText" class="_selectable">{{ stmt.note }}</div>
				</div>
			</div>
		</MkFolder>

		<div :class="$style.timeline" class="_gaps_s">
			<div
				v-for="slot in evidence.timeline"
				:key="slot.convSeq"
				:class="[$style.slotCard, slot.status === 'verified' || slot.status === 'deleted_verified' ? $style.slotVerified : $style.slotMeta]"
			>
				<div :class="$style.slotHeader">
					<span :class="$style.seqTag">#{{ slot.convSeq }}</span>
					<span v-if="slot.fromUserId" :class="$style.senderTag">{{ slot.fromUserId }}</span>
					<MkTime v-if="slot.serverCreatedAt" :time="slot.serverCreatedAt"/>
					<span v-for="role in slot.submitterRoles ?? []" :key="role" :class="$style.sourceBadge">
						{{ role === 'reporter' ? i18n.ts._heartlink.adminSourceReporter : i18n.ts._heartlink.adminSourceRespondent }}
					</span>
				</div>

				<template v-if="slot.status === 'verified' || slot.status === 'deleted_verified'">
					<div :class="$style.messageText" class="_selectable">{{ slot.text ?? '' }}</div>
					<div v-if="slot.disclosures && slot.disclosures.length > 0" :class="$style.attachmentsRow">
						<template v-for="disc in slot.disclosures" :key="disc.evidenceId">
							<span v-for="att in disc.attachments ?? []" :key="att.blobId" :class="$style.attachmentBadge">
								<i class="ti ti-paperclip"></i>
								{{ i18n.tsx._heartlink.adminAttachmentVerified({ bytes: String(att.ciphertextBytes) }) }}
							</span>
						</template>
					</div>
					<div :class="$style.verifyBadge">
						<i class="ti ti-lock-check"></i>
						{{ slot.verificationLevel === 'peer_verified' ? i18n.ts._heartlink.adminVerifyPeerVerified : i18n.ts._heartlink.adminVerifySenderBody }}
					</div>
					<div v-if="slot.status === 'deleted_verified'" :class="$style.deletedNote">
						{{ i18n.tsx._heartlink.adminSlotDeletedVerified({ seq: String(slot.convSeq) }) }}
					</div>
				</template>

				<div v-else-if="slot.status === 'undisclosed_present'" :class="$style.placeholder">
					{{ i18n.tsx._heartlink.adminSlotUndisclosed({ seq: String(slot.convSeq) }) }}
				</div>
				<div v-else-if="slot.status === 'deleted_undisclosed'" :class="$style.placeholder">
					{{ i18n.tsx._heartlink.adminSlotDeletedUndisclosed({ seq: String(slot.convSeq) }) }}
				</div>
				<div v-else-if="slot.status === 'unavailable'" :class="$style.placeholder">
					{{ i18n.tsx._heartlink.adminSlotUnavailable({ seq: String(slot.convSeq) }) }}
				</div>
				<div v-else :class="$style.placeholder">
					{{ i18n.tsx._heartlink.adminSlotControl({ seq: String(slot.convSeq) }) }}
				</div>
			</div>
		</div>

		<MkFolder v-if="evidence.tamperedRejections && evidence.tamperedRejections.length > 0" :defaultOpen="false">
			<template #icon><i class="ti ti-alert-triangle"></i></template>
			<template #label>{{ i18n.ts._heartlink.adminTamperedAuditTitle }} ({{ evidence.tamperedRejections.length }})</template>
			<div class="_gaps_s">
				<div v-for="rej in evidence.tamperedRejections" :key="rej.requestId" :class="$style.auditRow">
					<span>{{ rej.requestId }}</span>
					<span>{{ rej.reason }}</span>
					<MkTime v-if="rej.createdAt" :time="rej.createdAt"/>
				</div>
			</div>
		</MkFolder>

		<div v-if="evidence.state !== 'resolved'" :class="$style.actions" class="_buttons">
			<MkButton v-if="evidence.state === 'open'" primary small :wait="acting" @click="notifyRespondent">
				<i class="ti ti-bell"></i> {{ i18n.ts._heartlink.adminNotifyRespondent }}
			</MkButton>
			<MkButton
				v-if="evidence.state === 'moderator_reviewing' && evidence.round === 1"
				small
				:wait="acting"
				@click="requestSupplement"
			>
				<i class="ti ti-message-plus"></i> {{ i18n.ts._heartlink.adminRequestSupplement }}
			</MkButton>
			<template v-if="evidence.state === 'moderator_reviewing'">
				<MkButton small :wait="acting" @click="resolveCase('upheld')">
					<i class="ti ti-check"></i> {{ i18n.ts._heartlink.adminResolveUpheld }}
				</MkButton>
				<MkButton small :wait="acting" @click="resolveCase('overturned')">
					<i class="ti ti-x"></i> {{ i18n.ts._heartlink.adminResolveOverturned }}
				</MkButton>
				<MkButton small :wait="acting" @click="resolveCase('modified')">
					<i class="ti ti-adjustments"></i> {{ i18n.ts._heartlink.adminResolveModified }}
				</MkButton>
			</template>
		</div>
	</template>
</div>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';
import MkButton from '@/components/MkButton.vue';
import MkFolder from '@/components/MkFolder.vue';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

interface DisclosureAttachment {
	blobId: string;
	ciphertextBytes: number;
	status: string;
}

interface TimelineDisclosure {
	evidenceId: string;
	role: 'reporter' | 'respondent';
	attachments?: DisclosureAttachment[];
}

interface TimelineSlot {
	convSeq: number;
	status: 'verified' | 'undisclosed_present' | 'deleted_undisclosed' | 'deleted_verified' | 'control' | 'unavailable';
	fromUserId?: string;
	serverCreatedAt?: string | number;
	deletedAt?: string | number | null;
	text?: string | null;
	submitterRoles?: ('reporter' | 'respondent')[];
	verificationLevel?: 'sender_body' | 'peer_verified' | null;
	disclosures?: TimelineDisclosure[];
}

interface AdminCaseEvidence {
	reportId: string;
	appealId: string;
	version: number;
	round: number;
	state: 'open' | 'respondent_notified' | 'appeal_submitted' | 'moderator_supplement_requested' | 'moderator_reviewing' | 'resolved';
	allowedMinSeq: number;
	allowedMaxSeq: number;
	stopReasons?: string[];
	deadlineAt?: string | null;
	statements?: { role: string; round: number; note: string }[];
	timeline: TimelineSlot[];
	tamperedRejections?: { requestId: string; reason: string; createdAt?: string }[];
}

const props = defineProps<{
	reportId: string;
}>();

const emit = defineEmits<{
	(ev: 'resolved', reportId: string): void;
}>();

const loading = ref(true);
const acting = ref(false);
const loadError = ref<string | null>(null);
const evidence = ref<AdminCaseEvidence | null>(null);

const api = misskeyApi as (ep: string, params: Record<string, unknown>) => Promise<unknown>;

const stateLabel = computed(() => {
	switch (evidence.value?.state) {
		case 'open': return i18n.ts._heartlink.adminCaseStateOpen;
		case 'respondent_notified': return i18n.ts._heartlink.adminCaseStateNotified;
		case 'appeal_submitted': return i18n.ts._heartlink.adminCaseStateAppealSubmitted;
		case 'moderator_supplement_requested': return i18n.ts._heartlink.adminCaseStateSupplementRequested;
		case 'moderator_reviewing': return i18n.ts._heartlink.adminCaseStateReviewing;
		case 'resolved': return i18n.ts._heartlink.adminCaseStateResolved;
		default: return '';
	}
});

async function load() {
	loading.value = true;
	loadError.value = null;
	try {
		evidence.value = await api('admin/heartlink/abuse-evidence/show', {
			reportId: props.reportId,
		}) as AdminCaseEvidence;
	} catch (err) {
		loadError.value = err instanceof Error ? err.message : i18n.ts.somethingHappened;
	} finally {
		loading.value = false;
	}
}

async function notifyRespondent() {
	if (!evidence.value) return;
	acting.value = true;
	try {
		await api('admin/heartlink/abuse-appeals/notify-respondent', {
			reportId: evidence.value.reportId,
			appealId: evidence.value.appealId,
			expectedVersion: evidence.value.version,
			requestId: crypto.randomUUID(),
		});
		os.success();
		await load();
	} catch (err) {
		os.alert({ type: 'error', text: err instanceof Error ? err.message : i18n.ts.somethingHappened });
	} finally {
		acting.value = false;
	}
}

async function requestSupplement() {
	if (!evidence.value) return;
	const { canceled, result } = await os.inputText({
		title: i18n.ts._heartlink.adminRequestSupplement,
		text: i18n.ts._heartlink.adminSupplementPrompt,
		minLength: 1,
	});
	if (canceled || !result) return;
	acting.value = true;
	try {
		await api('admin/heartlink/abuse-appeals/request-supplement', {
			reportId: evidence.value.reportId,
			appealId: evidence.value.appealId,
			expectedVersion: evidence.value.version,
			requestId: crypto.randomUUID(),
			supplement: result,
		});
		os.success();
		await load();
	} catch (err) {
		os.alert({ type: 'error', text: err instanceof Error ? err.message : i18n.ts.somethingHappened });
	} finally {
		acting.value = false;
	}
}

async function resolveCase(outcome: 'upheld' | 'overturned' | 'modified') {
	if (!evidence.value) return;
	const { canceled, result } = await os.inputText({
		title: i18n.ts._heartlink.adminCaseTitle,
		text: i18n.ts._heartlink.adminResolveDecisionPrompt,
		minLength: 1,
	});
	if (canceled || !result) return;
	acting.value = true;
	try {
		await api('admin/heartlink/abuse-appeals/resolve', {
			reportId: evidence.value.reportId,
			appealId: evidence.value.appealId,
			expectedVersion: evidence.value.version,
			requestId: crypto.randomUUID(),
			outcome,
			decision: result,
		});
		os.alert({ type: 'success', text: i18n.ts._heartlink.adminCaseActionDone });
		await load();
		emit('resolved', props.reportId);
	} catch (err) {
		os.alert({ type: 'error', text: err instanceof Error ? err.message : i18n.ts.somethingHappened });
	} finally {
		acting.value = false;
	}
}

onMounted(load);
</script>

<style lang="scss" module>
.root {
	padding: 12px;
	border-radius: var(--MI-radius-sm);
	border: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-bg);
}

.topBar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}

.titleRow {
	display: flex;
	align-items: center;
	gap: 6px;
}

.stateBadge {
	padding: 2px 8px;
	border-radius: 999px;
	font-size: 0.8em;
	font-weight: 600;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
}

.metaRow {
	display: flex;
	flex-wrap: wrap;
	gap: 12px;
	font-size: 0.84em;
	opacity: 0.82;
}

.statementRow {
	padding: 8px 10px;
	border-radius: var(--MI-radius-sm);
	background: var(--MI_THEME-panel);
}

.timeline {
	display: flex;
	flex-direction: column;
}

.slotCard {
	padding: 10px 12px;
	border-radius: var(--MI-radius-sm);
	border: 1px solid var(--MI_THEME-divider);
}

.slotVerified {
	background: var(--MI_THEME-panel);
}

.slotMeta {
	background: transparent;
	opacity: 0.78;
}

.slotHeader {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	font-size: 0.82em;
	margin-bottom: 4px;
}

.seqTag {
	font-weight: 700;
	font-family: monospace;
}

.senderTag {
	opacity: 0.8;
}

.sourceBadge {
	padding: 1px 6px;
	border-radius: 4px;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
	font-size: 0.9em;
}

.messageText {
	white-space: pre-wrap;
	word-break: break-word;
	margin: 4px 0;
}

.attachmentsRow {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin: 4px 0;
}

.attachmentBadge {
	font-size: 0.78em;
	padding: 2px 8px;
	border-radius: 999px;
	border: 1px solid var(--MI_THEME-divider);
}

.verifyBadge {
	font-size: 0.78em;
	color: var(--MI_THEME-success);
	display: flex;
	align-items: center;
	gap: 4px;
}

.deletedNote {
	font-size: 0.8em;
	color: var(--MI_THEME-warn);
	margin-top: 4px;
}

.placeholder {
	font-size: 0.84em;
	font-style: italic;
}

.auditRow {
	display: flex;
	justify-content: space-between;
	gap: 8px;
	font-size: 0.82em;
	opacity: 0.85;
}

.actions {
	flex-wrap: wrap;
	padding-top: 4px;
}
</style>

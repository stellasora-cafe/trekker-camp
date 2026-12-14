<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	:class="$style.root"
	@dragover.stop="onDragover"
	@drop.stop="onDrop"
>
	<div v-if="!isPlainRoom && storageMode === 'memory_only'" :class="$style.memoryOnlyBanner">
		<i class="ti ti-alert-triangle"></i>
		<span>{{ i18n.ts._heartlink.memoryOnlyWarning }}</span>
	</div>

	<div v-if="user && (dmMode === 'request' || dmMode === 'reply')" :class="$style.dmNotice" role="status">
		<i :class="dmMode === 'request' ? 'ti ti-lock-open' : 'ti ti-lock'" aria-hidden="true"></i>
		<span>{{ dmMode === 'request' ? i18n.ts._heartlink.dmRequestNotice : i18n.ts._heartlink.dmReplyNotice }}</span>
	</div>

	<div v-if="readonlyReason" :class="$style.readonlyBanner" role="status">
		<div :class="$style.readonlyText">
			<i class="ti ti-lock"></i>
			<span>{{ readonlyMessage }}</span>
		</div>
		<MkButton
			v-if="(readonlyReason === 'dm_denied' || readonlyReason === 'dm_failed') && access === 'unlock'"
			small
			:class="$style.readonlyAction"
			@click="openHeartlinkDialog($i.id, 'unlock')"
		>
			{{ i18n.ts._heartlink.readonlyUnlockNow }}
		</MkButton>
		<MkButton
			v-if="readonlyReason !== 'checking'"
			primary
			small
			:class="$style.readonlyAction"
			@click="resolveReadonly"
		>
			{{ readonlyAction }}
		</MkButton>
	</div>

	<div v-if="legacyDraftAvailable && draftReady && !readonlyReason" :class="$style.legacyDraftBar">
		<span>{{ i18n.ts._heartlink.legacyDraftNotice }}</span>
		<div class="_buttons">
			<MkButton small @click="claimLegacy">{{ i18n.ts._heartlink.legacyDraftClaim }}</MkButton>
			<MkButton small @click="clearLegacy">{{ i18n.ts._heartlink.legacyDraftClear }}</MkButton>
		</div>
	</div>

	<textarea
		ref="textareaEl"
		v-model="text"
		:class="$style.textarea"
		class="_acrylic"
		:placeholder="i18n.ts.inputMessageHere"
		:readonly="textareaReadOnly || readonlyReason != null"
		:disabled="readonlyReason != null"
		@keydown="onKeydown"
		@paste="onPaste"
	></textarea>
	<footer :class="$style.footer">
		<div v-if="driveFile && driveFile.name == null" :class="$style.file" role="status">
			<MkLoading v-if="loadingFile" :em="true"/>
			<template v-else>
				{{ i18n.ts._heartlink.draftFileUnavailable }}
				<button class="_textButton" @click="loadDriveFile(driveFile.id)">{{ i18n.ts.retry }}</button>
			</template>
			<button class="_textButton" @click="clearFile">{{ i18n.ts.remove }}</button>
		</div>
		<div v-if="selectedFileName" :class="$style.file" @click="clearFile">
			<i :class="isPlainRoom || (user && dmMode === 'request') ? 'ti ti-file' : 'ti ti-lock'"></i> {{ selectedFileName }}
		</div>
		<div :class="$style.buttons">
			<button class="_button" :class="$style.button" :disabled="readonlyReason != null" @click="chooseFile"><i class="ti ti-photo-plus"></i></button>
			<button class="_button" :class="$style.button" :disabled="readonlyReason != null" @click="insertEmoji"><i class="ti ti-mood-happy"></i></button>
			<button class="_button" :class="[$style.button, $style.send]" :disabled="!canSend || sending || readonlyReason != null" :title="i18n.ts.send" @click="send">
				<template v-if="!sending"><i class="ti ti-send"></i></template><template v-if="sending"><MkLoading :em="true"/></template>
			</button>
		</div>
	</footer>
	<input ref="fileEl" style="display: none;" type="file" @change="onChangeFile"/>
</div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, watch, ref, shallowRef, computed, nextTick } from 'vue';
import * as Misskey from 'misskey-js';
import type { DmMode } from './room.vue';
import { formatTimeString } from '@/utility/format-time-string.js';
import { selectFile, uploadFile } from '@/utility/drive.js';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { prefer } from '@/preferences.js';
import { emojiPicker } from '@/utility/emoji-picker.js';
import { checkDragDataType, getDragData } from '@/drag-and-drop.js';
import MkButton from '@/components/MkButton.vue';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { heartlinkError, openHeartlinkDialog, renewHeartlinkInbox, useHeartlinkAccess } from '@/utility/heartlink/access.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const $i = ensureSignin();

const emit = defineEmits<{ roomUpgraded: [] }>();

const props = defineProps<{
	user?: Misskey.entities.UserDetailed | null;
	room?: Misskey.entities.ChatRoom | null;
	dmMode: DmMode;
	refreshDm: () => Promise<DmMode>;
}>();

const textareaEl = shallowRef<HTMLTextAreaElement>();
const fileEl = shallowRef<HTMLInputElement>();

const text = ref<string>('');
const localFile = ref<File | null>(null);
const driveFile = ref<{ id: string; name: string | null } | null>(null);
const loadingFile = ref(false);
const draftReady = ref(hasDraftAccess());
let applyingDraft = false;
let encryptedDraft = false;
const sending = ref(false);
const textareaReadOnly = ref(false);
const serverReadonly = ref<'peer_not_upgraded' | 'room_not_upgraded' | 'rekey_pending' | 'inbox_expired' | 'peer_inbox_expired' | null>(null);
const legacyDraftAvailable = ref(false);

const selectedFileName = computed(() => localFile.value?.name ?? driveFile.value?.name ?? null);
const canSend = computed(() => driveFile.value ? driveFile.value.name != null : !!text.value.trim() || localFile.value != null);
const isPlainRoom = computed(() => props.room?.protocolVersion === 0);
const { access, storageMode, problem, refresh } = useHeartlinkAccess($i.id, () => !isPlainRoom.value);

const readonlyReason = computed(() => {
	if (props.user) {
		if (props.dmMode === 'failed') return 'dm_failed';
		if (props.dmMode === 'denied') return 'dm_denied';
		if (props.dmMode === 'checking') return 'checking';
	}
	if (!isPlainRoom.value && access.value !== 'unlocked') return access.value;
	return serverReadonly.value;
});

// Start public reads and one-use handshakes when the composer offers the action.
watch(readonlyReason, reason => {
	if (reason === 'setup' || reason === 'unlock') heartlinkRuntime.preparePin(reason);
});

const readonlyAction = computed(() => {
	switch (readonlyReason.value) {
		case 'setup': return i18n.ts._heartlink.readonlySetupNow;
		case 'unlock': return i18n.ts._heartlink.readonlyUnlockNow;
		case 'reset': return i18n.ts._heartlink.pinResumeReset;
		case 'inbox_expired': return i18n.ts._heartlink.renewInbox;
		default: return i18n.ts.retry;
	}
});

const readonlyMessage = computed(() => {
	switch (readonlyReason.value) {
		case 'checking': return i18n.ts.loading;
		case 'failed': return problem.value;
		case 'dm_failed': return i18n.ts._heartlink.dmStatusFailed;
		case 'dm_denied': return i18n.ts._heartlink.accessDenied;
		case 'setup': return i18n.ts._heartlink.readonlyNeedSelfSetup;
		case 'unlock': return i18n.ts._heartlink.readonlyNeedUnlock;
		case 'reset': return i18n.ts._heartlink.pinResetWarning;
		case 'peer_not_upgraded': return i18n.ts._heartlink.readonlyPeerNotUpgraded;
		case 'room_not_upgraded': return i18n.ts._heartlink.readonlyRoomNotUpgraded;
		case 'rekey_pending': return i18n.ts._heartlink.readonlyRekeyPending;
		case 'inbox_expired': return i18n.ts._heartlink.inboxExpired;
		case 'peer_inbox_expired': return i18n.ts._heartlink.peerInboxExpired;
		default: return '';
	}
});

function getDraftKey() {
	return props.user ? 'user:' + props.user.id : 'room:' + props.room?.id;
}

function clearFile() {
	localFile.value = null;
	driveFile.value = null;
}

async function resolveReadonly() {
	const reason = readonlyReason.value;
	if (reason === 'failed') return refresh();
	if (reason === 'dm_failed' || reason === 'dm_denied') return props.refreshDm();
	if (reason === 'inbox_expired' && !await renewHeartlinkInbox()) return;
	if (reason === 'setup' || reason === 'unlock' || reason === 'reset') {
		if (!await openHeartlinkDialog($i.id, reason)) return;
	} else if (reason === 'room_not_upgraded' && isPlainRoom.value) {
		emit('roomUpgraded');
		return;
	}
	serverReadonly.value = null;
	await nextTick();
	textareaEl.value?.focus();
}

watch([text, driveFile, localFile], () => {
	if (applyingDraft) return;
	if (!text.value && !driveFile.value && !localFile.value) encryptedDraft = false;
	else if (props.user && (props.dmMode === 'reply' || props.dmMode === 'encrypted')) encryptedDraft = true;
	saveDraft();
});
watch(() => props.dmMode, mode => {
	if (props.user && (mode === 'reply' || mode === 'encrypted') && (text.value || driveFile.value || localFile.value)) {
		encryptedDraft = true;
		saveDraft();
	}
});
watch(isPlainRoom, (plain, previous) => {
	if (previous && !plain && serverReadonly.value === 'room_not_upgraded') serverReadonly.value = null;
});

function onPaste(ev: ClipboardEvent) {
	if (readonlyReason.value != null || !ev.clipboardData) return;

	const pastedFileName = 'yyyy-MM-dd HH-mm-ss [{{number}}]';
	const items = ev.clipboardData.items;

	if (items.length === 1 && items[0].kind === 'file') {
		const pastedFile = items[0].getAsFile();
		if (!pastedFile) return;
		const lio = pastedFile.name.lastIndexOf('.');
		const ext = lio >= 0 ? pastedFile.name.slice(lio) : '';
		const formattedName = formatTimeString(new Date(pastedFile.lastModified), pastedFileName).replace(/{{number}}/g, '1') + ext;
		localFile.value = new File([pastedFile], formattedName, { type: pastedFile.type });
		driveFile.value = null;
	} else if (items.length > 1 && items[0].kind === 'file') {
		os.alert({
			type: 'error',
			text: i18n.ts.onlyOneFileCanBeAttached,
		});
	}
}

function onDragover(ev: DragEvent) {
	if (readonlyReason.value != null || !ev.dataTransfer || ev.dataTransfer.items.length === 0) return;

	const isFile = ev.dataTransfer.items[0].kind === 'file';
	if (isFile || checkDragDataType(ev, ['driveFiles'])) {
		ev.preventDefault();
		switch (ev.dataTransfer.effectAllowed) {
			case 'all':
			case 'uninitialized':
			case 'copy':
			case 'copyLink':
			case 'copyMove':
				ev.dataTransfer.dropEffect = 'copy';
				break;
			case 'linkMove':
			case 'move':
				ev.dataTransfer.dropEffect = 'move';
				break;
			default:
				ev.dataTransfer.dropEffect = 'none';
				break;
		}
	}
}

function onDrop(ev: DragEvent): void {
	if (readonlyReason.value != null || !ev.dataTransfer) return;

	if (ev.dataTransfer.files.length === 1) {
		ev.preventDefault();
		localFile.value = ev.dataTransfer.files[0];
		driveFile.value = null;
		return;
	} else if (ev.dataTransfer.files.length > 1) {
		ev.preventDefault();
		os.alert({
			type: 'error',
			text: i18n.ts.onlyOneFileCanBeAttached,
		});
		return;
	}

	const droppedData = getDragData(ev, 'driveFiles');
	if (droppedData != null && droppedData[0]) {
		driveFile.value = droppedData[0];
		localFile.value = null;
		ev.preventDefault();
	}
}

function onKeydown(ev: KeyboardEvent) {
	if (readonlyReason.value != null) return;
	if (ev.isComposing || ev.key === 'Process' || ev.keyCode === 229) return;
	if (ev.key === 'Enter') {
		if (prefer.s['chat.sendOnEnter']) {
			if (!(ev.ctrlKey || ev.metaKey || ev.shiftKey)) {
				ev.preventDefault();
				void send();
			}
		} else if (ev.ctrlKey || ev.metaKey) {
			ev.preventDefault();
			void send();
		}
	}
}

function chooseFile(ev: PointerEvent) {
	if (readonlyReason.value != null) return;
	os.popupMenu([{
		text: i18n.ts.upload,
		icon: 'ti ti-upload',
		action: () => {
			fileEl.value?.click();
		},
	}, {
		text: i18n.ts.fromDrive,
		icon: 'ti ti-cloud',
		action: () => {
			selectFile({
				anchorElement: ev.currentTarget ?? ev.target,
				multiple: false,
				label: i18n.ts.selectFile,
			}).then(selectedFile => {
				if (selectedFile && readonlyReason.value == null) {
					driveFile.value = selectedFile;
					localFile.value = null;
				}
			});
		},
	}], ev.currentTarget ?? ev.target);
}

function onChangeFile() {
	if (readonlyReason.value != null || fileEl.value == null || fileEl.value.files == null) return;
	if (fileEl.value.files[0]) {
		localFile.value = fileEl.value.files[0];
		driveFile.value = null;
	}
	fileEl.value.value = '';
}

async function send() {
	if (!canSend.value || sending.value || readonlyReason.value != null) return;

	const target = props.user ? { userId: props.user.id } : props.room ? { roomId: props.room.id } : null;
	if (!target) return;

	sending.value = true;
	const draftKey = getDraftKey();
	const sentText = text.value;
	const sentLocalFile = localFile.value;
	const sentDriveFile = driveFile.value;
	try {
		// Only the explicitly labelled request path may send a readable DM.
		// Recheck before uploading anything, including after a missed reply on another device.
		const previousMode = props.dmMode;
		const mode = props.user && previousMode !== 'encrypted' ? await props.refreshDm() : previousMode;
		if (props.user && (mode === 'failed' || mode === 'denied' || mode === 'checking' || !hasDraftAccess())) return;
		if (props.user && mode === 'request') {
			if (new TextEncoder().encode(sentText).byteLength > 3036) {
				os.alert({ type: 'warning', text: i18n.ts._heartlink.dmRequestTooLong });
				return;
			}
			if (previousMode === 'reply' || encryptedDraft) {
				const { canceled } = await os.confirm({ type: 'warning', text: i18n.ts._heartlink.dmDraftConfirm });
				if (canceled || !hasDraftAccess() || await props.refreshDm() !== 'request') return;
			}
			const uploaded = sentLocalFile ? await uploadFile(sentLocalFile).filePromise : null;
			try {
				if (props.dmMode !== 'request' || !hasDraftAccess() || getDraftKey() !== draftKey) throw new Error('UPGRADE_REQUIRED');
				await heartlinkRuntime.call('sendDmRequest', [props.user.id, sentText || undefined, uploaded?.id ?? sentDriveFile?.id]);
			} catch (error) {
				if (uploaded && hasDraftAccess() && localFile.value === sentLocalFile && getDraftKey() === draftKey) {
					driveFile.value = uploaded;
					localFile.value = null;
				}
				const code = (error as { code?: string })?.code ?? (error instanceof Error ? error.message : '');
				if (code !== 'UPGRADE_REQUIRED') throw error;
				await props.refreshDm();
				os.alert({ type: 'warning', text: uploaded ? i18n.ts._heartlink.dmUploadChanged : i18n.ts._heartlink.dmRequestChanged });
				return;
			}
		} else if (isPlainRoom.value && props.room) {
			const fileId = sentLocalFile ? (await uploadFile(sentLocalFile).filePromise).id : sentDriveFile?.id;
			await misskeyApi('chat/messages/create-to-room', {
				toRoomId: props.room.id,
				text: sentText || undefined,
				fileId,
			});
		} else {
			await heartlinkRuntime.sendEncryptedMessage(target, {
				text: sentText || undefined,
				localFile: sentLocalFile,
				driveFileId: sentDriveFile?.id ?? null,
			});
			if (props.user && props.dmMode !== 'encrypted') void props.refreshDm();
		}
		if (hasDraftAccess()) {
			void heartlinkRuntime.call('clearDraft', [draftKey, { text: sentText, fileId: sentDriveFile?.id ?? null }]).catch(() => {});
		}
		if (getDraftKey() !== draftKey) return;
		const unchanged = text.value === sentText && localFile.value === sentLocalFile && driveFile.value === sentDriveFile;
		applyingDraft = unchanged;
		if (unchanged) encryptedDraft = false;
		if (text.value === sentText) text.value = '';
		if (localFile.value === sentLocalFile && driveFile.value === sentDriveFile) clearFile();
		await nextTick();
		applyingDraft = false;
	} catch (err) {
		if (err == null) return; // The drive uploader already displayed the rejection.
		const code = (err as { code?: string; message?: string })?.code ?? (err instanceof Error ? err.message : '');
		if (code.includes('UPGRADE_REQUIRED')) {
			serverReadonly.value = props.user ? 'peer_not_upgraded' : 'room_not_upgraded';
			if (isPlainRoom.value) emit('roomUpgraded');
		} else if (props.user && code === 'HEARTLINK_ACCESS_DENIED') {
			if (await props.refreshDm() !== 'denied') os.alert({ type: 'error', text: heartlinkError(err) });
		} else if (code === 'INBOX_EXPIRED' || code === 'PEER_INBOX_EXPIRED') {
			serverReadonly.value = code === 'INBOX_EXPIRED' ? 'inbox_expired' : 'peer_inbox_expired';
		} else if (code.includes('REKEY_REQUIRED')) {
			serverReadonly.value = 'rekey_pending';
		} else {
			os.alert({ type: 'error', text: heartlinkError(err) });
		}
	} finally {
		sending.value = false;
	}
}

function saveDraft() {
	if (!hasDraftAccess() || applyingDraft) return;
	if (!text.value && !driveFile.value) {
		void heartlinkRuntime.call('clearDraft', [getDraftKey()]).catch(() => {});
		return;
	}
	void heartlinkRuntime.call('saveDraft', [getDraftKey(), {
		text: text.value,
		fileId: driveFile.value?.id ?? null,
		encryptedDraft,
	}]).catch(() => {});
}

function hasDraftAccess() {
	const state = heartlinkRuntime.state;
	return state.status === 'unlocked' && state.userId === $i.id;
}

async function claimLegacy() {
	if (!hasDraftAccess() || readonlyReason.value != null) return;
	const key = getDraftKey();
	try {
		const draft = await heartlinkRuntime.claimLegacyDraft(key);
		if (draft && hasDraftAccess() && key === getDraftKey()) {
			encryptedDraft = !!props.user;
			text.value = draft.text;
			driveFile.value = draft.file;
			localFile.value = null;
		}
		legacyDraftAvailable.value = false;
	} catch (error) {
		os.alert({ type: 'error', text: heartlinkError(error) });
	}
}

function clearLegacy() {
	heartlinkRuntime.clearLegacyDraft(getDraftKey());
	legacyDraftAvailable.value = false;
}

async function insertEmoji(ev: MouseEvent) {
	if (readonlyReason.value != null) return;
	textareaReadOnly.value = true;
	const target = ev.currentTarget ?? ev.target;
	if (target == null) return;

	let pos = textareaEl.value?.selectionStart ?? 0;
	let posEnd = textareaEl.value?.selectionEnd ?? text.value.length;
	emojiPicker.show(
		target as HTMLElement,
		emoji => {
			if (readonlyReason.value != null) return;
			const textBefore = text.value.substring(0, pos);
			const textAfter = text.value.substring(posEnd);
			text.value = textBefore + emoji + textAfter;
			pos += emoji.length;
			posEnd += emoji.length;
		},
		() => {
			textareaReadOnly.value = false;
			nextTick(() => textareaEl.value?.focus());
		},
	);
}

async function loadDraft(signal: AbortSignal) {
	const key = getDraftKey();
	const saved = await heartlinkRuntime.call('loadDraft', [key]).catch(() => null) as { text?: string; fileId?: string; encryptedDraft?: boolean } | null;
	if (!saved || signal.aborted || !hasDraftAccess() || key !== getDraftKey() || canSend.value || driveFile.value) return;
	applyingDraft = true;
	encryptedDraft = !!props.user && (saved.encryptedDraft !== false || props.dmMode === 'reply' || props.dmMode === 'encrypted');
	text.value = saved.text ?? '';
	if (saved.fileId) driveFile.value = { id: saved.fileId, name: null };
	await nextTick();
	applyingDraft = false;
	if (saved.fileId && !signal.aborted) void loadDriveFile(saved.fileId);
}

async function loadDriveFile(fileId: string) {
	loadingFile.value = true;
	try {
		const file = await misskeyApi('drive/files/show', { fileId });
		if (hasDraftAccess() && driveFile.value?.id === fileId) driveFile.value.name = file.name;
	} catch {
		// Keep the original ID in the encrypted draft until the user explicitly removes it.
	} finally {
		loadingFile.value = false;
	}
}

function syncDraftAccess() {
	draftReady.value = hasDraftAccess();
}

watch(draftReady, (ready, previous, onCleanup) => {
	if (ready) {
		const controller = new AbortController();
		onCleanup(() => controller.abort());
		void loadDraft(controller.signal);
	} else if (previous && !isPlainRoom.value) {
		text.value = '';
		clearFile();
	}
}, { immediate: true });
onMounted(() => {
	heartlinkRuntime.addEventListener('change', syncDraftAccess);
	syncDraftAccess();
	try {
		legacyDraftAvailable.value = Object.hasOwn(heartlinkRuntime.inspectLegacyDrafts(), getDraftKey());
	} catch {
		// Legacy local storage can be disabled or contain invalid data.
	}
});
onBeforeUnmount(() => heartlinkRuntime.removeEventListener('change', syncDraftAccess));
</script>

<style lang="scss" module>
.root {
	position: relative;
	border-bottom: none;
	border-radius: 14px 14px 0 0;
	overflow: clip;
}

.textarea {
	cursor: auto;
	display: block;
	width: 100%;
	min-width: 100%;
	max-width: 100%;
	min-height: 80px;
	max-height: min(32dvh, 14em);
	margin: 0;
	padding: 16px 16px 0 16px;
	resize: none;
	font-size: 1em;
	font-family: inherit;
	outline: none;
	border: none;
	border-radius: 0;
	box-shadow: none;
	box-sizing: border-box;
	color: var(--MI_THEME-fg);
	field-sizing: content;
}

.footer {
	position: sticky;
	bottom: 0;
	background: var(--MI_THEME-panel);
}

.file {
	padding: 8px 14px;
	cursor: pointer;
	font-size: 0.88em;
	overflow-wrap: anywhere;
	max-height: 3em;
	overflow-y: auto;
}

.buttons {
	display: flex;
}

.button {
	height: 50px;
	aspect-ratio: 1;

	&:hover {
		color: var(--MI_THEME-accent);
	}
}

.send {
	margin-left: auto;
	color: var(--MI_THEME-accent);
}

.memoryOnlyBanner {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 8px 14px;
	background: var(--MI_THEME-warnBg, var(--MI_THEME-accentedBg));
	color: var(--MI_THEME-warn, var(--MI_THEME-fg));
	font-size: 0.84em;
	border-bottom: 1px solid var(--MI_THEME-divider);
}

.dmNotice {
	display: flex;
	align-items: center;
	gap: 0.55em;
	padding: 8px 14px;
	font-size: 0.85em;
	line-height: 1.5;
	background: var(--MI_THEME-panel);
	border-bottom: 1px solid var(--MI_THEME-divider);
}

.readonlyBanner {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 10px 14px;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-fg);
	font-size: 0.86em;
}

.readonlyText {
	display: flex;
	flex: 1 1 180px;
	align-items: center;
	gap: 8px;
}

.readonlyAction {
	flex-shrink: 0;
	margin-inline-start: auto;
}

@media (max-height: 520px) {
	.root {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		max-height: min(45dvh, max(84px, 100dvh - 188px));
		overflow-y: auto;
		background: var(--MI_THEME-panel);
	}

	.root > div,
	.file {
		grid-column: 1 / -1;
		padding: 4px 10px;
	}

	.footer {
		display: contents;
	}

	.file {
		order: 1;
	}

	.textarea {
		min-width: 0;
		min-height: 40px;
		height: 40px;
		padding: 9px 10px;
	}

	.button {
		height: 40px;
	}

	.textarea:disabled,
	.textarea:disabled + .footer {
		display: none;
	}

	.readonlyBanner {
		gap: 6px;
	}

	.readonlyText {
		flex-basis: 140px;
	}
}

@media (max-height: 340px) {
	.root:has(.readonlyBanner) .dmNotice {
		display: none;
	}
}

.legacyDraftBar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	padding: 8px 14px;
	font-size: 0.82em;
	background: var(--MI_THEME-bg);
	border-bottom: 1px solid var(--MI_THEME-divider);
}
</style>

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

	<div v-if="readonlyReason" :class="$style.readonlyBanner">
		<div :class="$style.readonlyText">
			<i class="ti ti-lock"></i>
			<span>{{ readonlyMessage }}</span>
		</div>
		<MkButton
			v-if="readonlyReason === 'need_setup' || readonlyReason === 'need_unlock'"
			primary
			small
			@click="openPinModal(readonlyReason === 'need_setup' ? 'setup' : 'unlock')"
		>
			{{ readonlyReason === 'need_setup' ? i18n.ts._heartlink.readonlySetupNow : i18n.ts._heartlink.readonlyUnlockNow }}
		</MkButton>
	</div>

	<div v-if="legacyDraftAvailable" :class="$style.legacyDraftBar">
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
		<div v-if="selectedFileName" :class="$style.file" @click="clearFile">
			<i :class="isPlainRoom ? 'ti ti-file' : 'ti ti-lock'"></i> {{ selectedFileName }}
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
import { onMounted, watch, ref, shallowRef, computed, nextTick, onBeforeUnmount } from 'vue';
import * as Misskey from 'misskey-js';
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
import { misskeyApi } from '@/utility/misskey-api.js';

const $i = ensureSignin();

const emit = defineEmits<{ roomUpgraded: [] }>();

const props = defineProps<{
	user?: Misskey.entities.UserDetailed | null;
	room?: Misskey.entities.ChatRoom | null;
}>();

const textareaEl = shallowRef<HTMLTextAreaElement>();
const fileEl = shallowRef<HTMLInputElement>();

const text = ref<string>('');
const localFile = ref<File | null>(null);
const driveFile = ref<Misskey.entities.DriveFile | null>(null);
const sending = ref(false);
const textareaReadOnly = ref(false);
const runtimeStatus = ref(heartlinkRuntime.state.status);
const storageMode = ref(heartlinkRuntime.state.storageMode);
const hasPendingOnboarding = ref(heartlinkRuntime.state.hasPendingOnboarding);
const hasCloudIdentity = ref(false);
const serverReadonly = ref<'peer_not_upgraded' | 'room_not_upgraded' | 'rekey_pending' | null>(null);
const legacyDraftAvailable = ref(false);

const selectedFileName = computed(() => localFile.value?.name ?? driveFile.value?.name ?? null);
const canSend = computed(() => (text.value != null && text.value !== '') || localFile.value != null || driveFile.value != null);
const isPlainRoom = computed(() => props.room?.protocolVersion === 0);

const readonlyReason = computed(() => {
	if (isPlainRoom.value) return serverReadonly.value;
	if (runtimeStatus.value === 'setup') return hasCloudIdentity.value && !hasPendingOnboarding.value ? 'need_unlock' : 'need_setup';
	if (runtimeStatus.value === 'locked') return 'need_unlock';
	return serverReadonly.value;
});

const readonlyMessage = computed(() => {
	switch (readonlyReason.value) {
		case 'need_setup': return i18n.ts._heartlink.readonlyNeedSelfSetup;
		case 'need_unlock': return i18n.ts._heartlink.readonlyNeedUnlock;
		case 'peer_not_upgraded': return i18n.ts._heartlink.readonlyPeerNotUpgraded;
		case 'room_not_upgraded': return i18n.ts._heartlink.readonlyRoomNotUpgraded;
		case 'rekey_pending': return i18n.ts._heartlink.readonlyRekeyPending;
		default: return '';
	}
});

function getDraftKey() {
	return props.user ? 'user:' + props.user.id : 'room:' + props.room?.id;
}

function syncRuntimeStatus() {
	runtimeStatus.value = heartlinkRuntime.state.status;
	storageMode.value = heartlinkRuntime.state.storageMode;
	hasPendingOnboarding.value = heartlinkRuntime.state.hasPendingOnboarding;
}

function clearFile() {
	localFile.value = null;
	driveFile.value = null;
}

async function openPinModal(mode: 'setup' | 'unlock') {
	const { dispose } = await os.popupAsyncWithDialog(import('@/components/HeartlinkPinModal.vue').then(x => x.default), {
		mode,
	}, {
		done: () => {
			syncRuntimeStatus();
			serverReadonly.value = null;
		},
		closed: () => dispose(),
	});
}

watch([text, driveFile], saveDraft);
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
				if (selectedFile) {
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
	try {
		if (isPlainRoom.value && props.room) {
			let fileId = driveFile.value?.id ?? null;
			if (localFile.value) {
				const uploaded = await uploadFile(localFile.value).filePromise;
				fileId = uploaded.id;
			}
			await misskeyApi('chat/messages/create-to-room', {
				toRoomId: props.room.id,
				text: text.value ? text.value : undefined,
				fileId: fileId ?? undefined,
			});
			clear();
			return;
		}
		await heartlinkRuntime.sendEncryptedMessage(target, {
			text: text.value ? text.value : undefined,
			localFile: localFile.value,
			driveFileId: driveFile.value?.id ?? null,
		});
		clear();
	} catch (err) {
		const code = (err as { code?: string; message?: string })?.code ?? (err instanceof Error ? err.message : '');
		if (code.includes('UPGRADE_REQUIRED')) {
			serverReadonly.value = props.user ? 'peer_not_upgraded' : 'room_not_upgraded';
			if (isPlainRoom.value) emit('roomUpgraded');
		} else if (code.includes('REKEY_REQUIRED')) {
			serverReadonly.value = 'rekey_pending';
		} else {
			os.alert({ type: 'error', text: code || i18n.ts.somethingHappened });
		}
	} finally {
		sending.value = false;
	}
}

function clear() {
	text.value = '';
	localFile.value = null;
	driveFile.value = null;
	deleteDraft();
}

function saveDraft() {
	if (heartlinkRuntime.state.status !== 'unlocked') return;
	void heartlinkRuntime.call('saveDraft', [getDraftKey(), {
		text: text.value,
		fileId: driveFile.value?.id ?? null,
	}]).catch(() => {});
}

function deleteDraft() {
	if (heartlinkRuntime.state.status !== 'unlocked') return;
	void heartlinkRuntime.call('clearDraft', [getDraftKey()]).catch(() => {});
}

async function claimLegacy() {
	const key = getDraftKey();
	const drafts = heartlinkRuntime.inspectLegacyDrafts();
	const entry = drafts[key] as { data?: { text?: string; file?: Misskey.entities.DriveFile | null } } | undefined;
	if (entry?.data) {
		text.value = entry.data.text ?? '';
		driveFile.value = entry.data.file ?? null;
	}
	await heartlinkRuntime.claimLegacyDraft(key, key).catch(() => {});
	legacyDraftAvailable.value = false;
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

onMounted(async () => {
	heartlinkRuntime.addEventListener('change', syncRuntimeStatus);
	await heartlinkRuntime.unlock($i.id).catch(() => {});
	syncRuntimeStatus();

	if (heartlinkRuntime.state.status === 'setup' || heartlinkRuntime.state.status === 'locked') {
		hasCloudIdentity.value = await misskeyApi('heartlink/directory/get', { userId: $i.id }).then(() => true).catch(() => false);
	}

	const key = getDraftKey();
	const legacy = heartlinkRuntime.inspectLegacyDrafts();
	legacyDraftAvailable.value = Object.hasOwn(legacy, key);

	if (heartlinkRuntime.state.status === 'unlocked') {
		const saved = await heartlinkRuntime.call('loadDraft', [key]).catch(() => null) as { text?: string } | null;
		if (saved?.text) {
			text.value = saved.text;
		}
	}
});

onBeforeUnmount(() => {
	heartlinkRuntime.removeEventListener('change', syncRuntimeStatus);
});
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

.readonlyBanner {
	display: flex;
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
	align-items: center;
	gap: 8px;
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

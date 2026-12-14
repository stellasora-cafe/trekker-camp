<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :reversed="tab === 'chat'" :tabs="headerTabs" :actions="headerActions">
	<div v-if="tab === 'chat'" class="_spacer" :class="$style.timeline" style="--MI_SPACER-w: 700px;">
		<div class="_gaps">
			<div v-if="initializing">
				<MkLoading/>
			</div>

			<MkResult v-else-if="fetchError != null" :type="fetchError"/>

			<div v-else-if="messages.length === 0 && !nextPageId">
				<div class="_gaps" style="text-align: center;">
					<div>{{ i18n.ts._chat.noMessagesYet }}</div>
					<template v-if="user && dmMode === 'denied'">
						<div v-if="user.chatScope === 'followers'">{{ i18n.ts._chat.thisUserAllowsChatOnlyFromFollowers }}</div>
						<div v-else-if="user.chatScope === 'following'">{{ i18n.ts._chat.thisUserAllowsChatOnlyFromFollowing }}</div>
						<div v-else-if="user.chatScope === 'mutual'">{{ i18n.ts._chat.thisUserAllowsChatOnlyFromMutualFollowing }}</div>
						<div v-else-if="user.chatScope === 'none'">{{ i18n.ts._chat.thisUserNotAllowedChatAnyone }}</div>
					</template>
					<template v-else-if="room">
						<div>{{ i18n.ts._chat.inviteUserToChat }}</div>
					</template>
				</div>
			</div>

			<div v-else ref="timelineEl" class="_gaps">
				<MkLoading v-if="messages.length && !visibleMessages.length"/>
				<div v-if="nextPageId">
					<MkButton :class="$style.more" :wait="moreFetching" primary rounded @click="fetchMore">{{ i18n.ts.loadMore }}</MkButton>
				</div>

				<TransitionGroup
					:enterActiveClass="prefer.s.animation ? $style.transition_x_enterActive : ''"
					:leaveActiveClass="prefer.s.animation ? $style.transition_x_leaveActive : ''"
					:enterFromClass="prefer.s.animation ? $style.transition_x_enterFrom : ''"
					:leaveToClass="prefer.s.animation ? $style.transition_x_leaveTo : ''"
					:moveClass="prefer.s.animation ? $style.transition_x_move : ''"
					tag="div" class="_gaps"
				>
					<template v-for="item in timeline.toReversed()" :key="item.id">
						<XMessage v-if="item.type === 'item'" :message="item.data" @retry="retryMessage(item.data.id)"/>
						<div v-else-if="item.type === 'security'" :class="$style.securityDivider" :data-testid="item.encrypted ? 'dm-encrypted' : 'dm-plain'">
							<i :class="item.encrypted ? 'ti ti-lock' : 'ti ti-lock-open'" aria-hidden="true"></i>
							{{ item.encrypted ? i18n.ts._heartlink.dmEncrypted : i18n.ts._heartlink.dmPlain }}
						</div>
						<div v-else-if="item.type === 'date'" :class="$style.dateDivider">
							<span><i class="ti ti-chevron-up"></i> {{ item.nextText }}</span>
							<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
							<span>{{ item.prevText }} <i class="ti ti-chevron-down"></i></span>
						</div>
					</template>
				</TransitionGroup>
			</div>

			<div v-if="user && (!user.canChat || user.host !== null)">
				<MkInfo warn>{{ i18n.ts._chat.chatNotAvailableInOtherAccount }}</MkInfo>
			</div>

			<MkInfo v-if="$i.policies.chatAvailability !== 'available'" warn>{{ $i.policies.chatAvailability === 'readonly' ? i18n.ts._chat.chatIsReadOnlyForThisAccountOrServer : i18n.ts._chat.chatNotAvailableForThisAccountOrServer }}</MkInfo>
			<MkInfo v-if="historySyncFailed" warn>
				{{ i18n.ts._heartlink.historySyncFailed }}
				<button class="_textButton" @click="syncRoomHistory">{{ i18n.ts.retry }}</button>
			</MkInfo>
		</div>
	</div>

	<div v-else-if="tab === 'search'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<MkButton v-if="protocolCheck === 'failed'" @click="refreshRoom">{{ i18n.ts.retry }}</MkButton>
		<XSearch v-if="userId || room != null" :inert="protocolCheck != null" :userId="userId" :dmMode="userId ? dmMode : undefined" :roomId="roomId" :roomProtocolVersion="room?.protocolVersion"/>
	</div>

	<div v-else-if="tab === 'members'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<XMembers v-if="room != null" :key="membersKey" :room="room" @inviteUser="inviteUser"/>
	</div>

	<div v-else-if="tab === 'info'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<XInfo v-if="room != null" :room="room" @updated="refreshRoom"/>
	</div>

	<template #footer>
		<div v-show="tab === 'chat'" :class="$style.footer">
			<div class="_gaps">
				<Transition name="fade">
					<div v-show="showIndicator" :class="$style.new">
						<button class="_buttonPrimary" :class="$style.newButton" @click="onIndicatorClick">
							<i class="fas ti-fw fa-arrow-circle-down" :class="$style.newIcon"></i>{{ i18n.ts._chat.newMessage }}
						</button>
					</div>
				</Transition>
				<MkButton v-if="protocolCheck === 'failed'" @click="refreshRoom">{{ i18n.ts.retry }}</MkButton>
				<XForm v-if="initialized" :inert="protocolCheck != null" :user="user" :room="room" :dmMode="dmMode" :refreshDm="refreshDm" :class="$style.form" @roomUpgraded="refreshRoom"/>
			</div>
		</div>
	</template>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, useTemplateRef, computed, onMounted, onBeforeUnmount, onDeactivated, onActivated, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { computeRoomConvId, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { getScrollContainer } from '@@/js/scroll.js';
import XMessage from './XMessage.vue';
import XForm from './room.form.vue';
import XSearch from './room.search.vue';
import { ensureHeartlinkUnlocked, heartlinkError } from '@/utility/heartlink/access.js';
import XMembers from './room.members.vue';
import XInfo from './room.info.vue';
import type { MenuItem } from '@/types/menu.js';
import type { PageHeaderItem } from '@/types/page-header.js';
import * as os from '@/os.js';
import { useStream } from '@/stream.js';
import * as sound from '@/utility/sound.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { definePage } from '@/page.js';
import { prefer } from '@/preferences.js';
import MkButton from '@/components/MkButton.vue';
import { useRouter } from '@/router.js';
import { useMutationObserver } from '@/composables/use-mutation-observer.js';
import MkInfo from '@/components/MkInfo.vue';
import { makeDateSeparatedTimelineComputedRef } from '@/utility/timeline-date-separate.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import type { RawMessage } from '@/utility/heartlink/runtime.js';

const $i = ensureSignin();
const router = useRouter();

const props = defineProps<{
	userId?: string;
	roomId?: string;
}>();

export type HeartlinkAttachmentView = {
	url: string;
	kind: 'original' | 'thumbnail';
	isImage: boolean;
	name: string;
	downloadOriginal?: () => Promise<string>;
};

export type NormalizedChatMessage = Omit<Misskey.entities.ChatMessageLite, 'fromUser' | 'reactions'> & {
	fromUser: Misskey.entities.UserLite;
	reactions: (Misskey.entities.ChatMessageLite['reactions'][number] & {
		user: Misskey.entities.UserLite;
	})[];
	heartlinkAttachments?: HeartlinkAttachmentView[];
	heartlinkDecryptState?: 'pending' | 'ready' | 'failed' | 'locked' | 'previousIdentity';
	heartlinkAttachmentFailed?: boolean;
	heartlinkError?: string;
};

const initializing = ref(false);
const initialized = ref(false);
const membersKey = ref(0);
const fetchError = ref<'notFound' | 'error' | null>(null);
const moreFetching = ref(false);
const messages = ref<NormalizedChatMessage[]>([]);
const nextPageId = ref<string>();
const user = ref<Misskey.entities.UserDetailed | null>(null);
const room = ref<Misskey.entities.ChatRoom | null>(null);
const protocolCheck = ref<'checking' | 'failed' | null>(null);
let roomRevision = 0;
const historySyncFailed = ref(false);
let mainConnection: Misskey.IChannelConnection<Misskey.Channels['main']> | undefined;
let syncRunning = false;
let syncRequested = false;
let refreshTimer: number | undefined;
const connection = ref<Misskey.IChannelConnection<Misskey.Channels['chatUser']> | Misskey.IChannelConnection<Misskey.Channels['chatRoom']> | null>(null);
const showIndicator = ref(false);
const timelineEl = useTemplateRef('timelineEl');
const visibleMessages = computed(() => messages.value.filter(item => item.heartlinkDecryptState !== 'pending'));
const datedMessages = makeDateSeparatedTimelineComputedRef(visibleMessages);
type SecurityDivider = { type: 'security'; id: string; encrypted: boolean };
const timeline = computed(() => {
	if (!props.userId) return datedMessages.value;
	const rows: (typeof datedMessages.value[number] | SecurityDivider)[] = [];
	let index = 0;
	for (const item of datedMessages.value) {
		rows.push(item);
		if (item.type !== 'item') continue;
		const older = visibleMessages.value[++index];
		const encrypted = item.data.encryptionVersion === 1;
		if (!older || encrypted !== (older.encryptionVersion === 1)) {
			rows.push({ type: 'security', id: 'security-' + item.id, encrypted });
		}
	}
	return rows;
});

export type DmMode = Misskey.entities.HeartlinkDmStatusResponse['mode'] | 'checking' | 'denied' | 'failed';
const dmMode = ref<DmMode>('checking');
let encryptedDm = false;
let dmRevision = 0;

function observeEncryptedDm() {
	encryptedDm = true;
	if (dmMode.value === 'request' || dmMode.value === 'reply') dmMode.value = 'encrypted';
}

async function refreshDm(): Promise<DmMode> {
	if (!props.userId || recoveryDisposed) return 'failed';
	const revision = ++dmRevision;
	try {
		const { mode } = await misskeyApi('heartlink/dm/status', { userId: props.userId });
		if (recoveryDisposed || revision !== dmRevision) return 'failed';
		if (mode === 'encrypted') encryptedDm = true;
		dmMode.value = encryptedDm ? 'encrypted' : mode;
	} catch (error) {
		if (recoveryDisposed || revision !== dmRevision) return 'failed';
		dmMode.value = (error as { code?: string })?.code === 'HEARTLINK_ACCESS_DENIED' ? 'denied' : 'failed';
	}
	return dmMode.value;
}

const SCROLL_HEAD_THRESHOLD = 200;

// column-reverseなので本来はスクロール位置の最下部への追従は不要なはずだが、おそらくブラウザのバグにより、最下部にスクロールした状態でも追従されない場合がある(スクロール位置が少数になることがあるのが関わっていそう)
// そのため補助としてMutationObserverを使って追従を行う
useMutationObserver(timelineEl, {
	subtree: true,
	childList: true,
	attributes: false,
}, () => {
	const scrollContainer = getScrollContainer(timelineEl.value);
	if (!scrollContainer) return;
	// column-reverseなのでscrollTopは負になる
	if (-scrollContainer.scrollTop < SCROLL_HEAD_THRESHOLD) {
		scrollContainer.scrollTo({
			top: 0,
			behavior: 'instant',
		});
	}
});

const rawV1Messages = new Map<string, RawMessage>();
const rawV1Controls = new Map<string, { raw: RawMessage; fromUser: Misskey.entities.UserLite }>();
const activeConvIds = new Set<string>();
const inFlightMessageIds = new Set<string>();
const pendingDecrypts = new Set<string>();
const downloads = new AbortController();

function isV1ControlOrTombstone(message: Misskey.entities.ChatMessageLite | Misskey.entities.ChatMessage): 'tombstone' | 'control' | null {
	const raw = message as unknown as RawMessage;
	if (raw.encryptionVersion !== 1) return null;
	if (!raw.wire) return 'tombstone';
	if (raw.kind && raw.kind !== 'message') return 'control';
	return null;
}

async function applyV1Control(raw: RawMessage, fromUser: Misskey.entities.UserLite) {
	if (heartlinkRuntime.state.status !== 'unlocked') {
		await heartlinkRuntime.unlock($i.id).catch(() => {});
	}
	if (heartlinkRuntime.state.status !== 'unlocked') return;
	try {
		const decrypted = await heartlinkRuntime.decryptChatMessage(raw);
		if (recoveryDisposed || !decrypted.verified || !decrypted.targetId) return;
		const target = messages.value.find(m => m.id === decrypted.targetId);
		if (decrypted.kind === 'delete') {
			onDeleted(decrypted.targetId);
		} else if (decrypted.kind === 'react' && decrypted.emoji && target) {
			if (!target.reactions.some(r => r.reaction === decrypted.emoji && r.user.id === fromUser.id)) {
				target.reactions.push({ reaction: decrypted.emoji, user: fromUser });
			}
		} else if (decrypted.kind === 'unreact' && decrypted.emoji && target) {
			const idx = target.reactions.findIndex(r => r.reaction === decrypted.emoji && r.user.id === fromUser.id);
			if (idx !== -1) target.reactions.splice(idx, 1);
		}
	} catch { /* Ignore undecryptable control frames. */ }
}

async function resolveDecryptedFields(raw: RawMessage): Promise<Partial<NormalizedChatMessage>> {
	try {
		const decrypted = await heartlinkRuntime.decryptChatMessage(raw);
		if (!decrypted.verified || recoveryDisposed) {
			if (decrypted.error === 'PREVIOUS_IDENTITY') return { text: null, heartlinkDecryptState: 'previousIdentity' };
			return { text: null, heartlinkDecryptState: 'failed', heartlinkError: decrypted.error ? heartlinkError(new Error(decrypted.error)) : undefined };
		}
		let heartlinkAttachments: HeartlinkAttachmentView[] | undefined;
		let heartlinkAttachmentFailed = false;
		if (decrypted.attachments.length > 0 && raw.convId) {
			activeConvIds.add(raw.convId);
			const hasThumbnail = decrypted.attachments.some(a => a.manifest[1] === 'thumbnail');
			const primaryStreams = hasThumbnail
				? decrypted.attachments.filter(a => a.manifest[1] === 'thumbnail')
				: decrypted.attachments;
			const originals = decrypted.attachments.filter(a => a.manifest[1] === 'original');
			const loaded = await Promise.all(primaryStreams.map(async (stream, i): Promise<HeartlinkAttachmentView | null> => {
				try {
					const blobUrl = await heartlinkRuntime.attachmentUrl(raw.convId!, stream, downloads.signal);
					const fileName = stream.name || `${i18n.ts.file}-${i + 1}`;
					const isImage = hasThumbnail || stream.manifest[1] === 'thumbnail' || await isImageBlobUrl(blobUrl);
					const original = hasThumbnail ? originals[i] : null;
					let originalUrl: string | undefined;
					return {
						url: blobUrl,
						kind: stream.manifest[1] as 'original' | 'thumbnail',
						isImage,
						name: fileName,
						downloadOriginal: original ? async () => originalUrl ??= await heartlinkRuntime.attachmentUrl(raw.convId!, original, downloads.signal) : undefined,
					};
				} catch {
					return null;
				}
			}));
			const valid = loaded.filter((x): x is HeartlinkAttachmentView => x != null);
			heartlinkAttachmentFailed = valid.length !== loaded.length;
			if (valid.length > 0) heartlinkAttachments = valid;
		}
		return {
			text: decrypted.text ?? null,
			heartlinkAttachments,
			heartlinkAttachmentFailed,
			heartlinkError: undefined,
			heartlinkDecryptState: 'ready',
		};
	} catch {
		return { text: null, heartlinkDecryptState: 'failed' };
	}
}

function ingestMessages(list: (Misskey.entities.ChatMessageLite | Misskey.entities.ChatMessage)[]): NormalizedChatMessage[] {
	const out: NormalizedChatMessage[] = [];
	for (const item of list) {
		if (props.userId && item.encryptionVersion === 1) observeEncryptedDm();
		const kind = isV1ControlOrTombstone(item);
		if (kind === 'tombstone') continue;
		if (kind === 'control') {
			const fromUser = item.fromUser ?? (item.fromUserId === $i.id ? $i : user.value!);
			const raw = item as unknown as RawMessage;
			rawV1Controls.set(raw.id, { raw, fromUser });
			continue;
		}
		out.push(normalizeMessage(item));
	}
	return out;
}

async function isImageBlobUrl(url: string): Promise<boolean> {
	try {
		const res = await window.fetch(url);
		// Slice only the first 16 bytes from the Blob so large video/archive attachments are never copied into RAM.
		const head = (await res.blob()).slice(0, 16);
		const buf = new Uint8Array(await head.arrayBuffer());
		if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true; // PNG
		if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
		if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return true; // GIF
		if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true; // WebP
		if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70 && buf[8] === 0x61 && buf[9] === 0x76 && buf[10] === 0x69 && (buf[11] === 0x66 || buf[11] === 0x73)) return true; // AVIF
		return false;
	} catch {
		return false;
	}
}

async function decryptMessageIntoState(raw: RawMessage) {
	if (inFlightMessageIds.has(raw.id) || recoveryDisposed) return;
	inFlightMessageIds.add(raw.id);
	try {
		if (heartlinkRuntime.state.status === 'opening') await heartlinkRuntime.unlock($i.id).catch(() => {});
		if (recoveryDisposed || !rawV1Messages.has(raw.id)) return;
		const resolved = heartlinkRuntime.state.status === 'unlocked'
			? await resolveDecryptedFields(raw)
			: null;
		const target = messages.value.find(m => m.id === raw.id);
		if (!recoveryDisposed && target) Object.assign(target, resolved && heartlinkRuntime.state.status === 'unlocked'
			? resolved : { text: null, heartlinkDecryptState: 'locked', heartlinkAttachments: undefined });
	} finally {
		inFlightMessageIds.delete(raw.id);
		queueMicrotask(drainDecrypts);
	}
}

function drainDecrypts() {
	// Leave room in the worker queue for new sends, including after a long reconnect.
	while (!recoveryDisposed && inFlightMessageIds.size < 4 && pendingDecrypts.size > 0) {
		const id = pendingDecrypts.values().next().value!;
		pendingDecrypts.delete(id);
		const raw = rawV1Messages.get(id);
		if (raw) void decryptMessageIntoState(raw);
	}
}

async function retryMessage(id: string) {
	if (!await ensureHeartlinkUnlocked($i.id) || recoveryDisposed) return;
	const raw = rawV1Messages.get(id);
	if (raw) await decryptMessageIntoState(raw);
}

let controlsReady = Promise.resolve();

function hydrateMessages() {
	for (const message of messages.value) {
		if (!message.heartlinkDecryptState || message.heartlinkDecryptState === 'ready') continue;
		const raw = rawV1Messages.get(message.id);
		if (raw && !inFlightMessageIds.has(raw.id)) pendingDecrypts.add(raw.id);
	}
	drainDecrypts();
	// Apply control messages in chronological order even if attachment downloads are still pending.
	const controls = [...rawV1Controls.values()].sort((a, b) => a.raw.id.localeCompare(b.raw.id));
	controlsReady = controlsReady.then(async () => {
		for (const { raw, fromUser } of controls) {
			if (recoveryDisposed) return;
			await applyV1Control(raw, fromUser);
		}
	});
}

let lastStatus = heartlinkRuntime.state.status;

function onHeartlinkRuntimeChange() {
	const previous = lastStatus;
	lastStatus = heartlinkRuntime.state.status;
	if (lastStatus === 'unlocked' && previous !== 'unlocked') {
		hydrateMessages();
		void decryptRoomInfo();
		void syncRoomHistory();
	} else if (previous === 'unlocked' && lastStatus !== 'unlocked') {
		if (room.value?.protocolVersion === 1) room.value = { ...room.value, name: '', description: '' };
		historySyncFailed.value = false;
		for (const message of messages.value) {
			if (!message.heartlinkDecryptState) continue;
			message.text = null;
			message.heartlinkAttachments = undefined;
			message.heartlinkAttachmentFailed = false;
			message.heartlinkDecryptState = 'locked';
			message.reactions = [];
		}
	}
}

async function syncRoomHistory() {
	if (room.value?.protocolVersion !== 1 || room.value.ownerId !== $i.id || $i.policies.chatAvailability !== 'available') return;
	if (syncRunning) {
		syncRequested = true;
		return;
	}
	syncRunning = true;
	historySyncFailed.value = false;
	try {
		do {
			syncRequested = false;
			if (recoveryDisposed || heartlinkRuntime.state.status !== 'unlocked') return;
			const more = await heartlinkRuntime.call('shareRoomHistory', [room.value.id], { signal: downloads.signal, priority: 'background' });
			if (more) syncRequested = true;
		} while (syncRequested);
	} catch {
		if (!recoveryDisposed && heartlinkRuntime.state.status === 'unlocked') historySyncFailed.value = true;
	} finally {
		syncRunning = false;
	}
}

function observeRoom(id: string) {
	if (mainConnection) return;
	const convId = toBase64Url(computeRoomConvId(window.location.origin, id));
	mainConnection = useStream().useChannel('main');
	mainConnection.on('heartlinkEpochCommitted', event => {
		if (event.convId !== convId || recoveryDisposed) return;
		window.clearTimeout(refreshTimer);
		refreshTimer = window.setTimeout(() => {
			membersKey.value++;
			void refreshRoom();
			hydrateMessages();
		}, 150);
	});
}

async function decryptRoomInfo() {
	const snapshot = room.value;
	if (!snapshot || snapshot.protocolVersion !== 1 || heartlinkRuntime.state.status !== 'unlocked') return;
	const meta = await heartlinkRuntime.decryptRoomInfo(snapshot.id, snapshot).catch(() => null);
	if (!recoveryDisposed && meta && room.value === snapshot && heartlinkRuntime.state.status === 'unlocked') {
		room.value = { ...room.value, name: meta.name, description: meta.description };
	}
}

function normalizeMessage(message: Misskey.entities.ChatMessageLite | Misskey.entities.ChatMessage): NormalizedChatMessage {
	const raw = message as unknown as RawMessage;
	const isV1 = raw.encryptionVersion === 1 && Boolean(raw.wire);
	const normalized: NormalizedChatMessage = {
		...message,
		fromUser: message.fromUser ?? (message.fromUserId === $i.id ? $i : user.value!),
		reactions: message.reactions.map(record => ({
			...record,
			user: record.user ?? (message.fromUserId === $i.id ? user.value! : $i),
		})),
		...(isV1 ? { heartlinkDecryptState: 'pending' as const } : {}),
	};
	if (isV1) {
		rawV1Messages.set(raw.id, raw);
	}
	return normalized;
}

function toFetchError(err: unknown): 'notFound' | 'error' {
	const code = (err as { code?: string } | null)?.code;
	return code === 'NO_SUCH_ROOM' || code === 'NO_SUCH_USER' ? 'notFound' : 'error';
}

async function refreshRoom() {
	if (!props.roomId) return;
	const revision = ++roomRevision;
	if (room.value?.protocolVersion === 0) protocolCheck.value = 'checking';
	const updated = await misskeyApi('chat/rooms/show', { roomId: props.roomId }).catch(error => {
		if (recoveryDisposed || revision !== roomRevision) return null;
		if (protocolCheck.value) protocolCheck.value = 'failed';
		if (toFetchError(error) === 'notFound') {
			initialized.value = false;
			fetchError.value = 'notFound';
			room.value = null;
			messages.value = [];
		}
		return null;
	});
	if (!recoveryDisposed && revision === roomRevision && updated) {
		protocolCheck.value = null;
		const prior = room.value;
		const unchanged = updated.protocolVersion === 1 && prior?.id === updated.id && prior.name &&
			prior.metadataRecord === updated.metadataRecord && prior.metadataCiphertext === updated.metadataCiphertext;
		room.value = unchanged ? { ...updated, name: prior.name, description: prior.description } : updated;
		if (updated.protocolVersion === 1) {
			observeRoom(updated.id);
			if (!unchanged) void decryptRoomInfo();
			void syncRoomHistory();
		}
	}
}

async function initialize() {
	const LIMIT = 20;

	if (initializing.value || recoveryDisposed) return;

	initializing.value = true;
	initialized.value = false;
	fetchError.value = null;

	if (props.userId) {
		void refreshDm();
		const result = await Promise.all([
			misskeyApi('users/show', { userId: props.userId }),
			misskeyApi('chat/messages/user-timeline', { userId: props.userId, limit: LIMIT }),
		]).catch(err => {
			fetchError.value = toFetchError(err);
			return null;
		});

		if (result == null || recoveryDisposed) {
			initializing.value = false;
			return;
		}

		const [u, m] = result;

		user.value = u;
		messages.value = ingestPage(m, LIMIT);

		connection.value = useStream().useChannel('chatUser', {
			otherId: user.value.id,
		});
		connection.value.on('message', onMessage);
		connection.value.on('deleted', onDeleted);
		connection.value.on('react', onReact);
		connection.value.on('unreact', onUnreact);
	} else if (props.roomId) {
		const [rResult, mResult] = await Promise.allSettled([
			misskeyApi('chat/rooms/show', { roomId: props.roomId }),
			misskeyApi('chat/messages/room-timeline', { roomId: props.roomId, limit: LIMIT }),
		]);

		if (recoveryDisposed) return;
		if (rResult.status === 'rejected') {
			fetchError.value = toFetchError(rResult.reason);
			initializing.value = false;
			return;
		}

		const r = rResult.value as Misskey.entities.ChatRoomsShowResponse;

		if (r.invitationExists) {
			const confirm = await os.confirm({
				type: 'question',
				title: r.name || i18n.ts._chat.roomChat,
				text: i18n.ts._chat.youAreNotAMemberOfThisRoomButInvited + '\n' + i18n.ts._chat.doYouAcceptInvitation,
			});
			if (confirm.canceled) {
				initializing.value = false;
				router.push('/chat');
				return;
			} else {
				try {
					if (r.protocolVersion === 1) {
						const unlocked = await ensureHeartlinkUnlocked($i.id);
						if (!unlocked) {
							initializing.value = false;
							router.push('/chat');
							return;
						}
						await heartlinkRuntime.joinEncryptedRoom(r.id);
					} else {
						await os.apiWithDialog('chat/rooms/join', { roomId: r.id });
					}
				} catch (err) {
					const text = r.protocolVersion === 1 ? heartlinkError(err) : i18n.ts.somethingHappened;
					os.alert({ type: 'error', text });
					initializing.value = false;
					router.push('/chat');
					return;
				}
				initializing.value = false;
				initialize();
				return;
			}
		}

		// ルーム情報は取れても、タイムラインの取得だけ失敗することがある（通信エラーなど）
		if (mResult.status === 'rejected') {
			fetchError.value = toFetchError(mResult.reason);
			initializing.value = false;
			return;
		}

		const m = mResult.value as Misskey.entities.ChatMessagesRoomTimelineResponse;

		room.value = r;
		if (r.protocolVersion === 1) {
			observeRoom(r.id);
			void decryptRoomInfo();
			void syncRoomHistory();
		}
		messages.value = ingestPage(m, LIMIT);

		connection.value = useStream().useChannel('chatRoom', {
			roomId: room.value.id,
		});
		connection.value.on('accessChanged', refreshRoom);
		connection.value.on('message', onMessage);
		connection.value.on('deleted', onDeleted);
		connection.value.on('react', onReact);
		connection.value.on('unreact', onUnreact);
	}

	hydrateMessages();
	window.document.addEventListener('visibilitychange', onVisibilitychange);

	initialized.value = true;
	initializing.value = false;
}

let isActivated = true;
let pendingRead: string | null = null;

function markVisibleRead() {
	if (!pendingRead || !connection.value || window.document.hidden || !isActivated || tab.value !== 'chat') return;
	connection.value.send('read', { id: pendingRead });
	pendingRead = null;
}

onDeactivated(() => {
	isActivated = false;
});

function ingestPage(page: Misskey.entities.ChatMessageLite[], limit: number) {
	// A page can consist entirely of hidden control records and tombstones.
	nextPageId.value = page.length === limit ? page.at(-1)?.id : undefined;
	return ingestMessages(page);
}

async function fetchMore() {
	const limit = 30;
	const untilId = nextPageId.value;
	if (moreFetching.value || !untilId || recoveryDisposed) return;
	moreFetching.value = true;
	try {
		const page = props.userId
			? await misskeyApi('chat/messages/user-timeline', { userId: props.userId, limit, untilId })
			: await misskeyApi('chat/messages/room-timeline', { roomId: props.roomId!, limit, untilId });
		if (recoveryDisposed) return;
		messages.value.push(...ingestPage(page, limit));
		hydrateMessages();
	} catch (err) {
		if (!recoveryDisposed) os.alert({ type: 'error', text: err instanceof Error ? err.message : i18n.ts.somethingHappened });
	} finally {
		moreFetching.value = false;
	}
}

let recoveryTouched: Set<string> | null = null;
let recoveryDisposed = false;

async function recoverMessages() {
	if (!initialized.value || recoveryTouched) return;
	if (room.value) void refreshRoom();
	if (props.userId) void refreshDm();
	const touched = new Set<string>();
	recoveryTouched = touched;
	const oldest = nextPageId.value ?? messages.value.at(-1)?.id;
	const recovered: NormalizedChatMessage[] = [];
	let untilId: string | undefined;
	try {
		while (!recoveryDisposed) {
			const page = props.userId
				? await misskeyApi('chat/messages/user-timeline', { userId: props.userId, limit: 100, untilId })
				: await misskeyApi('chat/messages/room-timeline', { roomId: props.roomId!, limit: 100, untilId });
			if (recoveryDisposed) return;
			recovered.push(...(oldest == null ? ingestPage(page, 100) : ingestMessages(page)));
			const next = page.map(message => message.id).sort().at(0);
			if (page.length < 100 || next == null || oldest == null || next <= oldest || next === untilId) break;
			untilId = next;
		}
		if (recoveryDisposed) return;
		const latest = new Map(messages.value.map(message => [message.id, message]));
		const merged = new Map<string, NormalizedChatMessage>();
		for (const message of recovered) {
			if (oldest != null && message.id < oldest) continue;
			const current = touched.has(message.id) ? latest.get(message.id) : message;
			if (current) merged.set(message.id, current);
		}
		for (const message of messages.value) {
			if (touched.has(message.id) || (oldest != null && message.id < oldest)) merged.set(message.id, message);
		}
		messages.value = [...merged.values()].sort((a, b) => a.id > b.id ? -1 : a.id < b.id ? 1 : 0);
		hydrateMessages();
	} catch { /* Keep the current conversation and draft during reconnect. */ } finally { recoveryTouched = null; }
}

function onMessage(message: Misskey.entities.ChatMessageLite) {
	if (recoveryDisposed) return;
	if (props.userId) {
		if (message.encryptionVersion === 1) observeEncryptedDm();
		else if (message.fromUserId !== $i.id && !encryptedDm && dmMode.value !== 'reply') void refreshDm();
	}
	if (message.encryptionVersion === 1 && room.value?.protocolVersion === 0 && protocolCheck.value !== 'checking') void refreshRoom();
	recoveryTouched?.add(message.id);
	const special = isV1ControlOrTombstone(message);
	if (special === 'tombstone') return;
	if (special === 'control') {
		const fromUser = message.fromUser ?? (message.fromUserId === $i.id ? $i : user.value!);
		const raw = message as unknown as RawMessage;
		rawV1Controls.set(raw.id, { raw, fromUser });
		controlsReady = controlsReady.then(() => applyV1Control(raw, fromUser));
		return;
	}
	if (messages.value.some(item => item.id === message.id)) return;
	const normalized = normalizeMessage(message);
	messages.value.unshift(normalized);
	const raw = rawV1Messages.get(message.id);
	if (raw) void decryptMessageIntoState(raw);
	if (message.fromUserId === $i.id) {
		sound.playMisskeySfx('chatMessage');
	} else {
		pendingRead = message.id;
		markVisibleRead();
	}
}

function onDeleted(id: string) {
	if (props.userId && !encryptedDm) void refreshDm();
	rawV1Messages.delete(id);
	rawV1Controls.delete(id);
	recoveryTouched?.add(id);
	const index = messages.value.findIndex(m => m.id === id);
	if (index !== -1) {
		messages.value.splice(index, 1);
	}
}

function onReact(ctx: Parameters<Misskey.Channels['chatUser']['events']['react']>[0] | Parameters<Misskey.Channels['chatRoom']['events']['react']>[0]) {
	recoveryTouched?.add(ctx.messageId);
	const message = messages.value.find(m => m.id === ctx.messageId);
	if (!message) return;
	const actor = ctx.user ?? (message.fromUserId === $i.id ? user.value : $i);
	if (!actor || message.reactions.some(r => r.reaction === ctx.reaction && r.user.id === actor.id)) return;
	message.reactions.push({ reaction: ctx.reaction, user: actor });
}

function onUnreact(ctx: Parameters<Misskey.Channels['chatUser']['events']['unreact']>[0] | Parameters<Misskey.Channels['chatRoom']['events']['unreact']>[0]) {
	recoveryTouched?.add(ctx.messageId);
	const message = messages.value.find(m => m.id === ctx.messageId);
	if (!message) return;
	const actor = ctx.user ?? (message.fromUserId === $i.id ? user.value : $i);
	if (!actor) return;
	const index = message.reactions.findIndex(r => r.reaction === ctx.reaction && r.user.id === actor.id);
	if (index !== -1) message.reactions.splice(index, 1);
}

function onIndicatorClick() {
	showIndicator.value = false;
}

function notifyNewMessage() {
	showIndicator.value = true;
}

function onVisibilitychange() {
	if (window.document.hidden) return;
	markVisibleRead();
	if (room.value) void refreshRoom();
	if (props.userId) void refreshDm();
}

onMounted(() => {
	heartlinkRuntime.addEventListener('change', onHeartlinkRuntimeChange);
	void heartlinkRuntime.unlock($i.id).catch(() => {});
	useStream().on('_reconnected_', recoverMessages);
	initialize();
});

onActivated(() => {
	isActivated = true;
	markVisibleRead();
	if (!initialized.value) {
		initialize();
	} else if (props.userId) {
		void refreshDm();
	}
});

onBeforeUnmount(() => {
	recoveryDisposed = true;
	downloads.abort();
	heartlinkRuntime.removeEventListener('change', onHeartlinkRuntimeChange);
	useStream().off('_reconnected_', recoverMessages);
	connection.value?.dispose();
	mainConnection?.dispose();
	window.clearTimeout(refreshTimer);
	window.document.removeEventListener('visibilitychange', onVisibilitychange);
	for (const convId of activeConvIds) heartlinkRuntime.releaseConversation(convId);
	activeConvIds.clear();
});

async function inviteUser() {
	if (room.value == null) return;

	const invitee = await os.selectUser({ includeSelf: false, localOnly: true });
	if ((room.value as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
		const unlocked = await ensureHeartlinkUnlocked($i.id);
		if (!unlocked) return;
		try {
			const invitation = await heartlinkRuntime.inviteToEncryptedRoom(room.value.id, invitee.id);
			membersKey.value++;
			if (invitation.signedInvite) os.success();
			else os.alert({ type: 'info', text: i18n.ts._heartlink.invitePendingSetup });
		} catch (err) {
			os.alert({ type: 'error', text: heartlinkError(err) });
		}
		return;
	}
	await os.apiWithDialog('chat/rooms/invitations/create', {
		roomId: room.value.id,
		userId: invitee.id,
	});
	membersKey.value++;
}

async function leaveRoom() {
	if (room.value == null) return;

	const { canceled } = await os.confirm({
		type: 'warning',
		text: i18n.ts.areYouSure,
	});
	if (canceled) return;

	if ((room.value as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
		const unlocked = await ensureHeartlinkUnlocked($i.id);
		if (!unlocked) return;
		try {
			await heartlinkRuntime.leaveEncryptedRoom(room.value.id);
		} catch (err) {
			os.alert({ type: 'error', text: heartlinkError(err) });
			return;
		}
	} else {
		await misskeyApi('chat/rooms/leave', {
			roomId: room.value.id,
		});
	}
	router.push('/chat');
}

function showMenu(ev: PointerEvent) {
	const menuItems: MenuItem[] = [];

	if (user.value && user.value.host == null && (dmMode.value === 'encrypted' || dmMode.value === 'reply')) {
		menuItems.push({
			text: i18n.ts._heartlink.verifyContact,
			icon: 'ti ti-shield-check',
			action: async () => {
				if (!user.value || !await ensureHeartlinkUnlocked($i.id)) return;
				const { dispose } = await os.popupAsyncWithDialog(import('@/components/HeartlinkContactVerifyModal.vue').then(x => x.default), {
					peer: user.value,
				}, {
					closed: () => dispose(),
				});
			},
		});
	}

	if (room.value) {
		if (room.value.ownerId === $i.id) {
			menuItems.push({
				text: i18n.ts._chat.inviteUser,
				icon: 'ti ti-user-plus',
				action: () => {
					inviteUser();
				},
			});
		} else {
			menuItems.push({
				text: i18n.ts._chat.leave,
				icon: 'ti ti-x',
				action: () => {
					leaveRoom();
				},
			});
		}
	}

	os.popupMenu(menuItems, ev.currentTarget ?? ev.target);
}

const tab = ref('chat');
watch(tab, markVisibleRead);

const headerTabs = computed(() => room.value ? [{
	key: 'chat',
	title: i18n.ts._chat.messages,
	icon: 'ti ti-messages',
}, {
	key: 'members',
	title: i18n.ts._chat.members,
	icon: 'ti ti-users',
}, {
	key: 'search',
	title: i18n.ts.search,
	icon: 'ti ti-search',
}, {
	key: 'info',
	title: i18n.ts.info,
	icon: 'ti ti-info-circle',
}] : props.roomId ? [{
	key: 'chat',
	title: i18n.ts._chat.messages,
	icon: 'ti ti-messages',
}] : [{
	key: 'chat',
	title: i18n.ts._chat.messages,
	icon: 'ti ti-messages',
}, {
	key: 'search',
	title: i18n.ts.search,
	icon: 'ti ti-search',
}]);

const headerActions = computed<PageHeaderItem[]>(() => room.value || (user.value && (dmMode.value === 'reply' || dmMode.value === 'encrypted')) ? [{
	icon: 'ti ti-dots',
	handler: showMenu,
}] : []);

definePage(computed(() => {
	if (initialized.value) {
		if (user.value) {
			return {
				userName: user.value,
				title: user.value.name ?? user.value.username,
				avatar: user.value,
			};
		} else if (room.value) {
			return {
				title: room.value.name || i18n.ts._chat.roomChat,
				icon: 'ti ti-users',
			};
		} else {
			return {
				title: i18n.ts.directMessage,
			};
		}
	} else {
		return {
			title: i18n.ts.directMessage,
		};
	}
}));
</script>

<style lang="scss" module>
.transition_x_move,
.transition_x_enterActive,
.transition_x_leaveActive {
	transition: opacity 0.2s cubic-bezier(0,.5,.5,1), transform 0.2s cubic-bezier(0,.5,.5,1) !important;
}
.transition_x_enterFrom,
.transition_x_leaveTo {
	opacity: 0;
	transform: translateY(80px);
}
.transition_x_leaveActive {
	position: absolute;
}

.root {
}

.more {
	margin: 0 auto;
}

.footer {
	width: 100%;
	padding-top: 8px;
}

.new {
	width: 100%;
	padding-bottom: 8px;
	text-align: center;
}

.newButton {
	display: inline-block;
	margin: 0;
	padding: 0 12px;
	line-height: 32px;
	font-size: 12px;
	border-radius: 16px;
}

.newIcon {
	display: inline-block;
	margin-right: 8px;
}

@container (max-height: 370px) {
	.timeline:global(._spacer) {
		padding-block: 2px;
	}

	.footer {
		padding-top: 0;
	}
}

.form {
	margin: 0 auto;
	width: 100%;
	max-width: 700px;
}

.fade-enter-active, .fade-leave-active {
	transition: opacity 0.1s;
}

.fade-enter-from, .fade-leave-to {
	transition: opacity 0.5s;
	opacity: 0;
}

.securityDivider {
	display: flex;
	justify-content: center;
	align-items: center;
	gap: 0.4em;
	padding-block: 0.45em;
	font-size: 0.85em;
	color: var(--MI_THEME-fgTransparentWeak, var(--MI_THEME-fg));
}

.dateDivider {
	display: flex;
	font-size: 85%;
	align-items: center;
	justify-content: center;
	gap: 0.5em;
	opacity: 0.75;
	border: solid 0.5px var(--MI_THEME-divider);
	border-radius: 999px;
	width: fit-content;
	padding: 0.5em 1em;
	margin: 0 auto;
}
</style>

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :reversed="tab === 'chat'" :tabs="headerTabs" :actions="headerActions">
	<div v-if="tab === 'chat'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<div class="_gaps">
			<div v-if="initializing">
				<MkLoading/>
			</div>

			<MkResult v-else-if="fetchError != null" :type="fetchError"/>

			<div v-else-if="messages.length === 0">
				<div class="_gaps" style="text-align: center;">
					<div>{{ i18n.ts._chat.noMessagesYet }}</div>
					<template v-if="user">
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
				<div v-if="canFetchMore">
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
						<XMessage v-if="item.type === 'item'" :message="item.data"/>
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
		</div>
	</div>

	<div v-else-if="tab === 'search'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<XSearch :userId="userId" :roomId="roomId" :roomProtocolVersion="(room as (Misskey.entities.ChatRoom & { protocolVersion?: number }) | null)?.protocolVersion ?? 0"/>
	</div>

	<div v-else-if="tab === 'members'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<XMembers v-if="room != null" :key="membersKey" :room="room" @inviteUser="inviteUser"/>
	</div>

	<div v-else-if="tab === 'info'" class="_spacer" style="--MI_SPACER-w: 700px;">
		<XInfo v-if="room != null" :room="room"/>
	</div>

	<template #footer>
		<div v-if="tab === 'chat'" :class="$style.footer">
			<div class="_gaps">
				<Transition name="fade">
					<div v-show="showIndicator" :class="$style.new">
						<button class="_buttonPrimary" :class="$style.newButton" @click="onIndicatorClick">
							<i class="fas ti-fw fa-arrow-circle-down" :class="$style.newIcon"></i>{{ i18n.ts._chat.newMessage }}
						</button>
					</div>
				</Transition>
				<XForm v-if="initialized" :user="user" :room="room" :class="$style.form"/>
			</div>
		</div>
	</template>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, useTemplateRef, computed, onMounted, onBeforeUnmount, onDeactivated, onActivated } from 'vue';
import * as Misskey from 'misskey-js';
import { getScrollContainer } from '@@/js/scroll.js';
import XMessage from './XMessage.vue';
import XForm from './room.form.vue';
import XSearch from './room.search.vue';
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
};

export type NormalizedChatMessage = Omit<Misskey.entities.ChatMessageLite, 'fromUser' | 'reactions'> & {
	fromUser: Misskey.entities.UserLite;
	reactions: (Misskey.entities.ChatMessageLite['reactions'][number] & {
		user: Misskey.entities.UserLite;
	})[];
	heartlinkAttachments?: HeartlinkAttachmentView[];
	heartlinkDecryptState?: 'pending' | 'ready' | 'failed';
};

const initializing = ref(false);
const initialized = ref(false);
const membersKey = ref(0);
const fetchError = ref<'notFound' | 'error' | null>(null);
const moreFetching = ref(false);
const messages = ref<NormalizedChatMessage[]>([]);
const canFetchMore = ref(false);
const user = ref<Misskey.entities.UserDetailed | null>(null);
const room = ref<Misskey.entities.ChatRoom | null>(null);
const connection = ref<Misskey.IChannelConnection<Misskey.Channels['chatUser']> | Misskey.IChannelConnection<Misskey.Channels['chatRoom']> | null>(null);
const showIndicator = ref(false);
const timelineEl = useTemplateRef('timelineEl');
const timeline = makeDateSeparatedTimelineComputedRef(messages);

const SCROLL_HEAD_THRESHOLD = 200;

// column-reverseなので本来はスクロール位置の最下部への追従は不要なはずだが、おそらくブラウザのバグにより、最下部にスクロールした状態でも追従されない場合がある(スクロール位置が少数になることがあるのが関わっていそう)
// そのため補助としてMutationObserverを使って追従を行う
useMutationObserver(timelineEl, {
	subtree: true,
	childList: true,
	attributes: false,
}, () => {
	const scrollContainer = getScrollContainer(timelineEl.value)!;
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
		if (!decrypted.verified || !decrypted.targetId) return;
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

const isHeartlinkUnlocked = () => heartlinkRuntime.state.status === 'unlocked';

async function ensureHeartlinkUnlocked(): Promise<boolean> {
	if (isHeartlinkUnlocked()) return true;
	await heartlinkRuntime.unlock($i.id).catch(() => {});
	if (isHeartlinkUnlocked()) return true;
	const hasCloud = await misskeyApi('heartlink/directory/get', { userId: $i.id }).then(() => true).catch(() => false);
	return new Promise<boolean>((resolve) => {
		void os.popupAsyncWithDialog(import('@/components/HeartlinkPinModal.vue').then(x => x.default), {
			mode: hasCloud && !heartlinkRuntime.state.hasPendingOnboarding ? 'unlock' : 'setup',
		}, {
			done: () => resolve(true),
			canceled: () => resolve(false),
			closed: () => resolve(isHeartlinkUnlocked()),
		}).then(({ dispose }) => {
			void dispose;
		});
	});
}

async function resolveDecryptedFields(raw: RawMessage): Promise<{
	text: string | null;
	heartlinkAttachments?: HeartlinkAttachmentView[];
	heartlinkDecryptState: 'ready' | 'failed';
}> {
	try {
		const decrypted = await heartlinkRuntime.decryptChatMessage(raw);
		if (!decrypted.verified) {
			return { text: null, heartlinkDecryptState: 'failed' };
		}
		let heartlinkAttachments: HeartlinkAttachmentView[] | undefined;
		if (decrypted.attachments.length > 0 && raw.convId) {
			activeConvIds.add(raw.convId);
			const hasThumbnail = decrypted.attachments.some(a => a.manifest[1] === 'thumbnail');
			const primaryStreams = hasThumbnail
				? decrypted.attachments.filter(a => a.manifest[1] === 'thumbnail')
				: decrypted.attachments;
			const loaded = await Promise.all(primaryStreams.map(async (stream, i) => {
				try {
					const blobUrl = await heartlinkRuntime.attachmentUrl(raw.convId!, stream);
					const fileName = stream.name || `${i18n.ts.file}-${i + 1}`;
					const isImage = hasThumbnail || stream.manifest[1] === 'thumbnail' || await isImageBlobUrl(blobUrl);
					return {
						url: blobUrl,
						kind: stream.manifest[1] as 'original' | 'thumbnail',
						isImage,
						name: fileName,
					};
				} catch {
					return null;
				}
			}));
			const valid = loaded.filter((x): x is HeartlinkAttachmentView => x != null);
			if (valid.length > 0) heartlinkAttachments = valid;
		}
		return {
			text: decrypted.text ?? null,
			...(heartlinkAttachments ? { heartlinkAttachments } : {}),
			heartlinkDecryptState: 'ready',
		};
	} catch {
		return { text: null, heartlinkDecryptState: 'failed' };
	}
}

async function ingestMessages(list: (Misskey.entities.ChatMessageLite | Misskey.entities.ChatMessage)[]): Promise<NormalizedChatMessage[]> {
	const out: NormalizedChatMessage[] = [];
	const controls: { raw: RawMessage; fromUser: Misskey.entities.UserLite }[] = [];
	const pendingV1: { idx: number; raw: RawMessage }[] = [];
	for (const item of list) {
		const kind = isV1ControlOrTombstone(item);
		if (kind === 'tombstone') continue;
		if (kind === 'control') {
			const fromUser = item.fromUser ?? (item.fromUserId === $i.id ? $i : user.value!);
			const raw = item as unknown as RawMessage;
			rawV1Controls.set(raw.id, { raw, fromUser });
			controls.push({ raw, fromUser });
			continue;
		}
		const normalized = normalizeMessage(item);
		const raw = item as unknown as RawMessage;
		if (raw.encryptionVersion === 1 && raw.wire) {
			pendingV1.push({ idx: out.length, raw });
		}
		out.push(normalized);
	}
	if (pendingV1.length > 0) {
		if (heartlinkRuntime.state.status !== 'unlocked') {
			await heartlinkRuntime.unlock($i.id).catch(() => {});
		}
		if (heartlinkRuntime.state.status === 'unlocked') {
			await Promise.all(pendingV1.map(async ({ idx, raw }) => {
				const resolved = await resolveDecryptedFields(raw);
				out[idx] = { ...out[idx], ...resolved };
			}));
		}
	}
	for (const ctrl of controls.reverse()) {
		void applyV1Control(ctrl.raw, ctrl.fromUser);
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
	if (heartlinkRuntime.state.status !== 'unlocked') {
		await heartlinkRuntime.unlock($i.id).catch(() => {});
	}
	if (heartlinkRuntime.state.status !== 'unlocked') return;
	const resolved = await resolveDecryptedFields(raw);
	const currentIdx = messages.value.findIndex(m => m.id === raw.id);
	if (currentIdx !== -1) {
		messages.value[currentIdx] = {
			...messages.value[currentIdx],
			...resolved,
		};
	}
}

function onHeartlinkRuntimeChange() {
	if (heartlinkRuntime.state.status !== 'unlocked') return;
	for (const raw of rawV1Messages.values()) {
		const existing = messages.value.find(m => m.id === raw.id);
		if (existing && existing.heartlinkDecryptState !== 'ready') {
			void decryptMessageIntoState(raw);
		}
	}
	for (const ctrl of rawV1Controls.values()) {
		void applyV1Control(ctrl.raw, ctrl.fromUser);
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

async function initialize() {
	const LIMIT = 20;

	if (initializing.value) return;

	initializing.value = true;
	initialized.value = false;
	fetchError.value = null;

	if (props.userId) {
		const result = await Promise.all([
			misskeyApi('users/show', { userId: props.userId }),
			misskeyApi('chat/messages/user-timeline', { userId: props.userId, limit: LIMIT }),
		]).catch(err => {
			fetchError.value = toFetchError(err);
			return null;
		});

		if (result == null) {
			initializing.value = false;
			return;
		}

		const [u, m] = result;

		user.value = u;
		messages.value = await ingestMessages(m);

		if (messages.value.length === LIMIT) {
			canFetchMore.value = true;
		}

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
					if ((r as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
						const unlocked = await ensureHeartlinkUnlocked();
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
					const text = err instanceof Error ? err.message : i18n.ts.somethingHappened;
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
		if ((r as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
			void heartlinkRuntime.unlock($i.id).then(() => heartlinkRuntime.decryptRoomInfo(r.id)).then(meta => {
				if (room.value && room.value.id === r.id) {
					room.value = { ...room.value, name: meta.name, description: meta.description };
				}
			}).catch(() => {});
		}
		messages.value = await ingestMessages(m);

		if (messages.value.length === LIMIT) {
			canFetchMore.value = true;
		}

		connection.value = useStream().useChannel('chatRoom', {
			roomId: room.value.id,
		});
		connection.value.on('message', onMessage);
		connection.value.on('deleted', onDeleted);
		connection.value.on('react', onReact);
		connection.value.on('unreact', onUnreact);
	}

	window.document.addEventListener('visibilitychange', onVisibilitychange);

	initialized.value = true;
	initializing.value = false;
}

let isActivated = true;

onActivated(() => {
	isActivated = true;
});

onDeactivated(() => {
	isActivated = false;
});

async function fetchMore() {
	const LIMIT = 30;

	moreFetching.value = true;

	const newMessages = props.userId ? await misskeyApi('chat/messages/user-timeline', {
		userId: user.value!.id,
		limit: LIMIT,
		untilId: messages.value[messages.value.length - 1].id,
	}) : await misskeyApi('chat/messages/room-timeline', {
		roomId: room.value!.id,
		limit: LIMIT,
		untilId: messages.value[messages.value.length - 1].id,
	});

	messages.value.push(...await ingestMessages(newMessages));

	canFetchMore.value = newMessages.length === LIMIT;
	moreFetching.value = false;
}

let recoveryTouched: Set<string> | null = null;
let recoveryDisposed = false;

async function recoverMessages() {
	if (!initialized.value || recoveryTouched) return;
	const touched = new Set<string>();
	recoveryTouched = touched;
	const oldest = messages.value.map(message => message.id).sort().at(0);
	const recovered: NormalizedChatMessage[] = [];
	let untilId: string | undefined;
	try {
		while (!recoveryDisposed) {
			const page = props.userId
				? await misskeyApi('chat/messages/user-timeline', { userId: props.userId, limit: 100, untilId })
				: await misskeyApi('chat/messages/room-timeline', { roomId: props.roomId!, limit: 100, untilId });
			recovered.push(...await ingestMessages(page));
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
	} catch { /* Keep the current conversation and draft during reconnect. */ } finally { recoveryTouched = null; }
}

async function onMessage(message: Misskey.entities.ChatMessageLite) {
	recoveryTouched?.add(message.id);
	const special = isV1ControlOrTombstone(message);
	if (special === 'tombstone') return;
	if (special === 'control') {
		const fromUser = message.fromUser ?? (message.fromUserId === $i.id ? $i : user.value!);
		const raw = message as unknown as RawMessage;
		rawV1Controls.set(raw.id, { raw, fromUser });
		void applyV1Control(raw, fromUser);
		return;
	}
	if (messages.value.some(item => item.id === message.id) || inFlightMessageIds.has(message.id)) return;
	inFlightMessageIds.add(message.id);
	try {
		let normalized = normalizeMessage(message);
		const raw = message as unknown as RawMessage;
		if (raw.encryptionVersion === 1 && raw.wire) {
			if (heartlinkRuntime.state.status !== 'unlocked') {
				await heartlinkRuntime.unlock($i.id).catch(() => {});
			}
			if (heartlinkRuntime.state.status === 'unlocked') {
				const resolved = await resolveDecryptedFields(raw);
				normalized = { ...normalized, ...resolved };
			}
		}
		if (messages.value.some(item => item.id === message.id)) return;
		sound.playMisskeySfx('chatMessage');
		messages.value.unshift(normalized);
	} finally {
		inFlightMessageIds.delete(message.id);
	}

	// TODO: DOM的にバックグラウンドになっていないかどうかも考慮する
	if (message.fromUserId !== $i.id && !window.document.hidden && isActivated) {
		connection.value?.send('read', {
			id: message.id,
		});
	}

	if (message.fromUserId !== $i.id) {
		//notifyNewMessage();
	}
}

function onDeleted(id: string) {
	recoveryTouched?.add(id);
	const index = messages.value.findIndex(m => m.id === id);
	if (index !== -1) {
		messages.value.splice(index, 1);
	}
}

function onReact(ctx: Parameters<Misskey.Channels['chatUser']['events']['react']>[0] | Parameters<Misskey.Channels['chatRoom']['events']['react']>[0]) {
	recoveryTouched?.add(ctx.messageId);
	const message = messages.value.find(m => m.id === ctx.messageId);
	if (message) {
		if (room.value == null) { // 1on1の時はuserは省略される
			message.reactions.push({
				reaction: ctx.reaction,
				user: message.fromUserId === $i.id ? user.value! : $i,
			});
		} else {
			message.reactions.push({
				reaction: ctx.reaction,
				user: ctx.user!,
			});
		}
	}
}

function onUnreact(ctx: Parameters<Misskey.Channels['chatUser']['events']['unreact']>[0] | Parameters<Misskey.Channels['chatRoom']['events']['unreact']>[0]) {
	recoveryTouched?.add(ctx.messageId);
	const message = messages.value.find(m => m.id === ctx.messageId);
	if (message) {
		const index = message.reactions.findIndex(r => r.reaction === ctx.reaction && r.user.id === ctx.user!.id);
		if (index !== -1) {
			message.reactions.splice(index, 1);
		}
	}
}

function onIndicatorClick() {
	showIndicator.value = false;
}

function notifyNewMessage() {
	showIndicator.value = true;
}

function onVisibilitychange() {
	if (window.document.hidden) return;
	// TODO
}

onMounted(() => {
	heartlinkRuntime.addEventListener('change', onHeartlinkRuntimeChange);
	void heartlinkRuntime.unlock($i.id).catch(() => {});
	useStream().on('_reconnected_', recoverMessages);
	initialize();
});

onActivated(() => {
	if (!initialized.value) {
		initialize();
	}
});

onBeforeUnmount(() => {
	recoveryDisposed = true;
	heartlinkRuntime.removeEventListener('change', onHeartlinkRuntimeChange);
	useStream().off('_reconnected_', recoverMessages);
	connection.value?.dispose();
	window.document.removeEventListener('visibilitychange', onVisibilitychange);
	for (const convId of activeConvIds) heartlinkRuntime.releaseConversation(convId);
	activeConvIds.clear();
});

async function inviteUser() {
	if (room.value == null) return;

	const invitee = await os.selectUser({ includeSelf: false, localOnly: true });
	if ((room.value as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
		const unlocked = await ensureHeartlinkUnlocked();
		if (!unlocked) return;
		try {
			await heartlinkRuntime.inviteToEncryptedRoom(room.value.id, invitee.id);
			membersKey.value++;
			os.success();
		} catch (err) {
			const text = err instanceof Error ? err.message : i18n.ts.somethingHappened;
			os.alert({ type: 'error', text });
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
		const unlocked = await ensureHeartlinkUnlocked();
		if (!unlocked) return;
		try {
			await heartlinkRuntime.leaveEncryptedRoom(room.value.id);
		} catch (err) {
			const text = err instanceof Error ? err.message : i18n.ts.somethingHappened;
			os.alert({ type: 'error', text });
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

	if (user.value && user.value.host == null) {
		menuItems.push({
			text: i18n.ts._heartlink.verifyContact,
			icon: 'ti ti-shield-check',
			action: async () => {
				if (!user.value) return;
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
}] : [{
	key: 'chat',
	title: i18n.ts._chat.messages,
	icon: 'ti ti-messages',
}, {
	key: 'search',
	title: i18n.ts.search,
	icon: 'ti ti-search',
}]);

const headerActions = computed<PageHeaderItem[]>(() => [{
	icon: 'ti ti-dots',
	handler: showMenu,
}]);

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
				title: room.value.name,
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

.footer {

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

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="[$style.root, { [$style.isMe]: isMe }]">
	<MkAvatar :class="[$style.avatar, prefer.s.useStickyIcons ? $style.useSticky : null]" :user="message.fromUser!" :link="!isMe" :preview="false"/>
	<div :class="[$style.body, (message.file != null || (heartlinkAttachments && heartlinkAttachments.length > 0)) ? $style.fullWidth : null]" @contextmenu.stop="onContextmenu">
		<div :class="$style.header"><MkUserName v-if="!isMe && prefer.s['chat.showSenderName'] && message.fromUser != null" :user="message.fromUser"/></div>
		<MkFukidashi :class="$style.fukidashi" :tail="isMe ? 'right' : 'left'" :fullWidth="message.file != null || (heartlinkAttachments != null && heartlinkAttachments.length > 0)" :accented="isMe">
			<Mfm
				v-if="message.text"
				ref="text"
				class="_selectable"
				:text="message.text"
				:i="$i"
				:nyaize="'respect'"
				:enableEmojiMenu="true"
				:enableEmojiMenuReaction="canReact"
			/>
			<MkMediaList v-if="message.file" :mediaList="[message.file]" :user="message.fromUser"/>
			<div v-if="heartlinkDecryptState === 'locked'" :class="$style.encryptedPlaceholder">
				<i class="ti ti-lock"></i>
				<span>{{ i18n.ts._heartlink.lockedMessage }}</span>
			</div>
			<div v-else-if="heartlinkDecryptState === 'previousIdentity'" :class="$style.encryptedPlaceholder">
				<i class="ti ti-lock"></i>
				<span>{{ i18n.ts._heartlink.beforeReset }}</span>
			</div>
			<div v-else-if="showDecryptFailed || attachmentFailed" :class="$style.encryptedPlaceholder">
				<i class="ti ti-alert-triangle"></i>
				<span>{{ attachmentFailed ? i18n.ts._heartlink.attachmentFailed : decryptError }}</span>
				<button class="_textButton" @click.stop="emit('retry')">{{ i18n.ts.retry }}</button>
			</div>
			<div v-if="heartlinkAttachments && heartlinkAttachments.length > 0" :class="$style.encryptedAttachments">
				<template v-for="(att, idx) in heartlinkAttachments" :key="att.url + idx">
					<a v-if="att.isImage" :href="att.url" :download="att.name" :class="$style.encryptedImageLink" :title="i18n.ts.download" @click="downloadImage($event, att)">
						<img :src="att.url" :alt="att.name" :class="$style.encryptedImage"/>
					</a>
					<a v-else :href="att.url" :download="att.name" :class="$style.encryptedFileChip">
						<i class="ti ti-lock"></i>
						<span>{{ att.name }}</span>
					</a>
				</template>
			</div>
		</MkFukidashi>
		<MkUrlPreview v-for="url in urls" :key="url" :url="url" style="margin: 8px 0;"/>
		<div :class="$style.footer">
			<button class="_textButton" style="color: currentColor;" @click="showMenu"><i class="ti ti-dots-circle-horizontal"></i></button>
			<span v-if="isSearchResult && !message.toRoomId && !isEncryptedV1"><i class="ti ti-lock-open"></i> {{ i18n.ts._heartlink.dmPlain }}</span>
			<MkTime :class="$style.time" :time="message.createdAt"/>
			<MkA v-if="isSearchResult && message.toRoomId" :to="`/chat/room/${message.toRoomId}`">{{ roomName || i18n.ts._chat.roomChat }}</MkA>
			<MkA v-else-if="isSearchResult && !isMe" :to="`/chat/user/${message.fromUserId}`">@{{ message.fromUser.username }}</MkA>
			<MkA v-else-if="isSearchResult && 'toUser' in message && message.toUser != null" :to="`/chat/user/${message.toUserId}`">@{{ message.toUser.username }}</MkA>
		</div>
		<TransitionGroup
			:enterActiveClass="prefer.s.animation ? $style.transition_reaction_enterActive : ''"
			:leaveActiveClass="prefer.s.animation ? $style.transition_reaction_leaveActive : ''"
			:enterFromClass="prefer.s.animation ? $style.transition_reaction_enterFrom : ''"
			:leaveToClass="prefer.s.animation ? $style.transition_reaction_leaveTo : ''"
			:moveClass="prefer.s.animation ? $style.transition_reaction_move : ''"
			tag="div" :class="$style.reactions"
		>
			<div v-for="record in message.reactions" :key="record.reaction + record.user.id" :class="[$style.reaction, record.user.id === $i.id ? $style.reactionMy : null]" @click="onReactionClick(record)">
				<MkAvatar :user="record.user" :link="false" :class="$style.reactionAvatar"/>
				<MkReactionIcon
					:withTooltip="true"
					:reaction="record.reaction.replace(/^:(\w+):$/, ':$1@.:')"
					:noStyle="true"
					:class="$style.reactionIcon"
				/>
			</div>
		</TransitionGroup>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, provide } from 'vue';
import * as mfm from 'mfm-js';
import * as Misskey from 'misskey-js';
import { url } from '@@/js/config.js';
import { isLink } from '@@/js/is-link.js';
import type { MenuItem } from '@/types/menu.js';
import type { HeartlinkAttachmentView, NormalizedChatMessage } from './room.vue';
import { extractUrlFromMfm } from '@/utility/extract-url-from-mfm.js';
import MkUrlPreview from '@/components/MkUrlPreview.vue';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import MkFukidashi from '@/components/MkFukidashi.vue';
import * as os from '@/os.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import MkMediaList from '@/components/MkMediaList.vue';
import { reactionPicker } from '@/utility/reaction-picker.js';
import * as sound from '@/utility/sound.js';
import MkReactionIcon from '@/components/MkReactionIcon.vue';
import { prefer } from '@/preferences.js';
import { DI } from '@/di.js';
import { getHTMLElementOrNull } from '@/utility/get-dom-node-or-null.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { ensureHeartlinkUnlocked, heartlinkError } from '@/utility/heartlink/access.js';

const $i = ensureSignin();

const props = defineProps<{
	message: NormalizedChatMessage | Misskey.entities.ChatMessage;
	isSearchResult?: boolean;
	roomName?: string;
}>();
const emit = defineEmits<{ retry: [] }>();

const isMe = computed(() => props.message.fromUserId === $i.id);
const isEncryptedV1 = computed(() => (props.message as { encryptionVersion?: number }).encryptionVersion === 1);
const heartlinkAttachments = computed(() => ('heartlinkAttachments' in props.message ? props.message.heartlinkAttachments : undefined));
const heartlinkDecryptState = computed(() => ('heartlinkDecryptState' in props.message ? props.message.heartlinkDecryptState : undefined));
const canReact = computed(() => $i.policies.chatAvailability === 'available' && (isEncryptedV1.value || props.message.toRoomId != null));
const showDecryptFailed = computed(() => isEncryptedV1.value && heartlinkDecryptState.value === 'failed' && !props.message.text && !(heartlinkAttachments.value && heartlinkAttachments.value.length > 0));
const attachmentFailed = computed(() => 'heartlinkAttachmentFailed' in props.message && props.message.heartlinkAttachmentFailed);
const decryptError = computed(() => ('heartlinkError' in props.message && props.message.heartlinkError) || i18n.ts._heartlink.unableToDecrypt);
const urls = computed(() => !isEncryptedV1.value && props.message.toRoomId && props.message.text ? extractUrlFromMfm(mfm.parse(props.message.text)) : []);

async function downloadImage(event: MouseEvent, attachment: HeartlinkAttachmentView) {
	if (!attachment.downloadOriginal) return;
	event.preventDefault();
	try {
		const link = window.document.createElement('a');
		link.href = await attachment.downloadOriginal();
		link.download = attachment.name;
		link.click();
	} catch {
		os.alert({ type: 'error', text: i18n.ts._heartlink.attachmentFailed });
	}
}

async function encryptedAction(action: () => Promise<unknown>) {
	if (!await ensureHeartlinkUnlocked($i.id)) return;
	try {
		await action();
	} catch (error) {
		os.alert({ type: 'error', text: heartlinkError(error) });
	}
}

function messageTarget() {
	if (props.message.toRoomId) return { roomId: props.message.toRoomId };
	const peerId = props.message.fromUserId === $i.id ? props.message.toUserId : props.message.fromUserId;
	return peerId ? { userId: peerId } : null;
}

function sendReaction(kind: 'react' | 'unreact', reaction: string) {
	if (isEncryptedV1.value) {
		const target = messageTarget();
		if (target) void encryptedAction(() => heartlinkRuntime.sendEncryptedReaction(target, props.message.id, kind, reaction));
		return;
	}
	void misskeyApi(kind === 'react' ? 'chat/messages/react' : 'chat/messages/unreact', {
		messageId: props.message.id,
		reaction,
	});
}

provide(DI.mfmEmojiReactCallback, (reaction) => {
	if (!canReact.value) return;

	sound.playMisskeySfx('reaction');
	sendReaction('react', reaction);
});

function react(ev: PointerEvent) {
	if (!canReact.value) return;

	const targetEl = getHTMLElementOrNull(ev.currentTarget ?? ev.target);
	if (!targetEl) return;

	reactionPicker.show(targetEl, null, async (reaction) => {
		sound.playMisskeySfx('reaction');
		sendReaction('react', reaction);
	});
}

function onReactionClick(record: Misskey.entities.ChatMessage['reactions'][0]) {
	if (!canReact.value) return;

	if (record.user.id === $i.id) {
		sendReaction('unreact', record.reaction);
	} else {
		if (!props.message.reactions.some(r => r.user.id === $i.id && r.reaction === record.reaction)) {
			sound.playMisskeySfx('reaction');
			sendReaction('react', record.reaction);
		}
	}
}

function onContextmenu(ev: PointerEvent) {
	if (ev.target && isLink(ev.target as HTMLElement)) return;
	if (window.getSelection()?.toString() !== '') return;

	showMenu(ev, true);
}

function showMenu(ev: PointerEvent, contextmenu = false) {
	const menu: MenuItem[] = [];

	if (!isMe.value && canReact.value) {
		menu.push({
			text: i18n.ts.reaction,
			icon: 'ti ti-mood-plus',
			action: (ev) => {
				react(ev);
			},
		});

		menu.push({
			type: 'divider',
		});
	}

	menu.push({
		text: i18n.ts.copyContent,
		icon: 'ti ti-copy',
		action: () => {
			copyToClipboard(props.message.text ?? '');
		},
	});

	menu.push({
		type: 'divider',
	});

	if (isMe.value && $i.policies.chatAvailability === 'available') {
		menu.push({
			text: i18n.ts.delete,
			icon: 'ti ti-trash',
			danger: true,
			action: () => {
				if (isEncryptedV1.value) {
					const target = messageTarget();
					if (target) void encryptedAction(() => heartlinkRuntime.sendEncryptedDelete(target, props.message.id));
					return;
				}
				misskeyApi('chat/messages/delete', {
					messageId: props.message.id,
				});
			},
		});
	}

	if (!isMe.value && props.message.fromUser != null) {
		menu.push({
			text: i18n.ts.reportAbuse,
			icon: 'ti ti-exclamation-circle',
			action: async () => {
				const encMsg = props.message as { encryptionVersion?: number; convId?: string | null };
				if (encMsg.encryptionVersion === 1 && encMsg.convId && props.message.toUserId != null) {
					const { dispose } = await os.popupAsyncWithDialog(import('@/components/MkAbuseReportWindow.vue').then(x => x.default), {
						user: props.message.fromUser!,
						heartlinkMessage: {
							convId: encMsg.convId,
							messageId: props.message.id,
						},
					}, {
						closed: () => dispose(),
					});
					return;
				}
				const localUrl = `${url}/chat/messages/${props.message.id}`;
				const { dispose } = await os.popupAsyncWithDialog(import('@/components/MkAbuseReportWindow.vue').then(x => x.default), {
					user: props.message.fromUser!,
					initialComment: `${localUrl}\n-----\n`,
				}, {
					closed: () => dispose(),
				});
			},
		});
	}

	if (contextmenu) {
		os.contextMenu(menu, ev);
	} else {
		os.popupMenu(menu, ev.currentTarget ?? ev.target);
	}
}
</script>

<style lang="scss" module>
.transition_reaction_move,
.transition_reaction_enterActive,
.transition_reaction_leaveActive {
	transition: opacity 0.2s cubic-bezier(0,.5,.5,1), transform 0.2s cubic-bezier(0,.5,.5,1) !important;
}
.transition_reaction_enterFrom,
.transition_reaction_leaveTo {
	opacity: 0;
	transform: scale(0.7);
}
.transition_reaction_leaveActive {
	position: absolute;
}

.root {
	position: relative;
	display: flex;

	&.isMe {
		flex-direction: row-reverse;
		text-align: right;

		.footer {
			flex-direction: row-reverse;
		}
	}
}

.avatar {
	display: block;
	width: 50px;
	height: 50px;

	&.useSticky {
		position: sticky;
		top: calc(16px + var(--MI-stickyTop, 0px));
	}
}

@container (max-width: 450px) {
	.root {
		&.isMe {
			.avatar {
				display: none;
			}
		}
	}

	.avatar {
		width: 42px;
		height: 42px;
	}

	.fukidashi {
		font-size: 90%;
	}
}

.body {
	margin: 0 12px;

	&.fullWidth {
		width: 100%;
	}
}

.header {
	min-height: 4px; // fukidashiの位置調整も兼ねるため
	font-size: 80%;
}

.fukidashi {
	text-align: left;
}

.content {
	overflow: clip;
	overflow-wrap: break-word;
	word-break: break-word;
}

.footer {
	display: flex;
	flex-direction: row;
	gap: 0.5em;
	margin-top: 4px;
	font-size: 75%;
}

.time {
	opacity: 0.5;
}

.reactions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin-top: 8px;

	&:empty {
		display: none;
	}
}

.reaction {
	display: flex;
	align-items: center;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 999px;
	padding: 8px;

	&.reactionMy {
		border-color: var(--MI_THEME-accent);
	}
}

.reactionAvatar {
	width: 24px;
	height: 24px;
	margin-right: 8px;
}

.reactionIcon {
	width: 24px;
	height: 24px;
}

.encryptedAttachments {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin-top: 6px;
}

.encryptedImageLink {
	display: inline-block;
	max-width: min(260px, 100%);
	border-radius: var(--MI-radius-sm);
	overflow: hidden;
}

.encryptedImage {
	display: block;
	max-width: 100%;
	max-height: 260px;
	object-fit: contain;
	border-radius: var(--MI-radius-sm);
}

.encryptedFileChip {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 6px 10px;
	border-radius: var(--MI-radius-sm);
	background: var(--MI_THEME-X3);
	color: inherit;
	text-decoration: none;
	font-size: 0.9em;
	overflow-wrap: anywhere;
}

.encryptedPlaceholder {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	opacity: 0.7;
	font-size: 0.88em;
	> button {
		flex-shrink: 0;
	}
}
</style>

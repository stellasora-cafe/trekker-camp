<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="history.length || requests.length" class="_gaps_s">
	<button v-if="requests.length" class="_button _panel" :class="$style.requests" data-testid="dm-requests" :aria-pressed="showRequests" :aria-label="showRequests ? i18n.ts._chat.history : i18n.ts._heartlink.dmRequests" @click="showRequests = !showRequests">
		<i :class="showRequests ? 'ti ti-arrow-left' : 'ti ti-mail'" aria-hidden="true"></i>
		<span>{{ i18n.ts._heartlink.dmRequests }}</span>
		<span :class="$style.requestCount">{{ requests.length }}{{ hasMore ? '+' : '' }}</span>
		<i v-if="!showRequests" class="ti ti-chevron-right" aria-hidden="true"></i>
	</button>
	<MkA
		v-for="item in showRequests ? requests : history"
		:key="item.id"
		:class="[$style.message, { [$style.isMe]: item.isMe, [$style.isRead]: item.message.isRead }]"
		class="_panel"
		:to="item.message.toRoomId ? `/chat/room/${item.message.toRoomId}` : `/chat/user/${item.other!.id}`"
	>
		<MkAvatar v-if="item.message.toRoomId" :class="$style.messageAvatar" :user="item.message.fromUser" indicator :preview="false"/>
		<MkAvatar v-else-if="item.other" :class="$style.messageAvatar" :user="item.other" indicator :preview="false"/>
		<div :class="$style.messageBody">
			<header v-if="item.message.toRoomId" :class="$style.messageHeader">
				<span :class="$style.messageHeaderName"><i class="ti ti-users"></i> {{ roomLabel(item.message.toRoom).name }}</span>
				<MkTime :time="item.message.createdAt" :class="$style.messageHeaderTime"/>
			</header>
			<header v-else :class="$style.messageHeader">
				<MkUserName :class="$style.messageHeaderName" :user="item.other!"/>
				<MkAcct :class="$style.messageHeaderUsername" :user="item.other!"/>
				<MkTime :time="item.message.createdAt" :class="$style.messageHeaderTime"/>
			</header>
			<div :class="$style.messageBodyText">
				<span v-if="item.isMe" :class="$style.youSaid">{{ i18n.ts.you }}:</span>
				<template v-if="item.message.encryptionVersion === 1"><i class="ti ti-lock"></i> {{ i18n.ts._heartlink.encryptedMessage }}</template>
				<template v-else>
					<span v-if="item.other" :class="$style.unencrypted"><i class="ti ti-lock-open"></i> {{ i18n.ts._heartlink.dmPlain }}</span>
					{{ item.message.text || item.message.file?.name }}
				</template>
			</div>
		</div>
	</MkA>
	<MkButton v-if="showRequests && hasMore" :wait="fetching" @click="loadMore">{{ i18n.ts.loadMore }}</MkButton>
</div>
<MkButton v-if="failed" @click="fetchHistory">{{ i18n.ts.retry }}</MkButton>
<MkResult v-else-if="!initializing && !history.length && !requests.length" type="empty" :text="i18n.ts._chat.noHistory"/>
<MkLoading v-if="initializing"/>
</template>

<script lang="ts" setup>
import { onActivated, onMounted, onUnmounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import { useStream } from '@/stream.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { useRoomLabels } from '@/utility/heartlink/room-labels.js';

const $i = ensureSignin();

const pageSize = 20;

function entries(messages: Misskey.entities.ChatMessage[]) {
	return messages.map(m => ({
		id: m.id,
		message: m,
		other: m.toRoomId ? null : (m.fromUserId === $i.id ? m.toUser : m.fromUser),
		isMe: m.fromUserId === $i.id,
	})).filter(item => item.message.toRoomId || item.other);
}

const history = ref<ReturnType<typeof entries>>([]);
const requests = ref<ReturnType<typeof entries>>([]);
const showRequests = ref(false);
const hasMore = ref(false);
const initializing = ref(true);
const fetching = ref(false);
const failed = ref(false);
let refreshPending = false;
const roomLabel = useRoomLabels($i.id, () => history.value.map(item => item.message.toRoom));

async function loadRequests(append: boolean) {
	const count = append ? pageSize : Math.max(pageSize, requests.value.length);
	const items: Misskey.entities.ChatMessage[] = [];
	let untilId = append ? requests.value.at(-1)?.id : undefined;
	while (items.length <= count) {
		const limit = Math.min(100, count + 1 - items.length);
		const messages: Misskey.entities.ChatMessage[] = await misskeyApi('chat/history', { room: false, requests: true, limit, untilId });
		items.push(...messages);
		if (messages.length < limit) break;
		untilId = messages.at(-1)?.id;
	}
	hasMore.value = items.length > count;
	const page = entries(items.slice(0, count));
	requests.value = append ? [...requests.value, ...page] : page;
	if (!requests.value.length) showRequests.value = false;
}

async function loadMore() {
	if (fetching.value) return;
	fetching.value = true;
	try {
		await loadRequests(true);
		failed.value = false;
	} catch {
		failed.value = true;
	} finally {
		fetching.value = false;
		if (refreshPending) void fetchHistory();
	}
}

async function fetchHistory() {
	if (fetching.value) {
		refreshPending = true;
		return;
	}
	fetching.value = true;
	refreshPending = failed.value = false;
	try {
		const [users, rooms] = await Promise.all([
			misskeyApi('chat/history', { room: false, requests: false }),
			misskeyApi('chat/history', { room: true }),
			loadRequests(false),
		]);
		history.value = entries([...users, ...rooms].sort((a, b) => b.id > a.id ? 1 : -1));
	} catch {
		failed.value = true;
	} finally {
		fetching.value = false;
		initializing.value = false;
		if (refreshPending) void fetchHistory();
	}
}

onActivated(() => {
	if (!initializing.value) void fetchHistory();
});

onMounted(() => {
	void fetchHistory();
	useStream().on('_reconnected_', fetchHistory);
	const connection = useStream().useChannel('main');
	connection.on('newChatMessage', fetchHistory);
	connection.on('chatHistoryChanged', fetchHistory);
	onUnmounted(() => {
		connection.dispose();
		useStream().off('_reconnected_', fetchHistory);
	});
});
</script>

<style lang="scss" module>
.requests {
	display: flex;
	align-items: center;
	gap: 0.7em;
	padding: 14px 20px;
	font-weight: bold;
	background: var(--MI_THEME-panel);

	&[aria-pressed="true"] {
		color: var(--MI_THEME-accent);
	}

	&:hover {
		background: var(--MI_THEME-hover);
	}
}

.requestCount {
	margin-left: auto;
	color: var(--MI_THEME-accent);
}

.unencrypted {
	margin-right: 0.4em;
	font-size: 0.8em;
	opacity: 0.8;
}

.message {
	position: relative;
	display: flex;
	padding: 16px 24px;

	&.isRead,
	&.isMe {
		opacity: 0.8;
	}

	&:not(.isMe):not(.isRead) {
		&::before {
			content: '';
			position: absolute;
			top: 8px;
			right: 8px;
			width: 8px;
			height: 8px;
			border-radius: 100%;
			background-color: var(--MI_THEME-accent);
		}
	}
}

@container (max-width: 500px) {
	.message {
		font-size: 90%;
		padding: 14px 20px;
	}
}

@container (max-width: 450px) {
	.message {
		font-size: 80%;
		padding: 12px 16px;
	}
}

.messageAvatar {
	width: 50px;
	height: 50px;
	margin: 0 16px 0 0;
}

@container (max-width: 500px) {
	.messageAvatar {
		width: 45px;
		height: 45px;
	}
}

@container (max-width: 450px) {
	.messageAvatar {
		width: 40px;
		height: 40px;
	}
}

.messageBody {
	flex: 1;
	min-width: 0;
}

.messageHeader {
	display: flex;
	align-items: center;
	margin-bottom: 2px;
	white-space: nowrap;
	overflow: clip;
}

.messageHeaderName {
	margin: 0;
	padding: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	font-size: 1em;
	font-weight: bold;
}

.messageHeaderUsername {
	margin: 0 8px;
}

.messageHeaderTime {
	margin-left: auto;
}

.messageBodyText {
	overflow: hidden;
	overflow-wrap: break-word;
	font-size: 1.1em;
}

.youSaid {
	font-weight: bold;
	margin-right: 0.5em;
}
</style>

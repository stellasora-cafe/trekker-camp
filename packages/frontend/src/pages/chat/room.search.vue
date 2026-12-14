<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<MkInput
		v-model="searchQuery"
		:placeholder="userId || roomId ? i18n.ts._chat.searchMessages : i18n.ts._heartlink.searchEncrypted"
		type="search"
		@enter="search()"
	>
		<template #prefix><i class="ti ti-search"></i></template>
	</MkInput>

	<MkButton v-if="userId || roomId || searchQuery.trim()" primary rounded :disabled="!searchQuery.trim() || indexingOlder || loading" @click="search">{{ i18n.ts.search }}</MkButton>

	<MkInfo v-if="searchError" warn>{{ searchError }}</MkInfo>
	<MkInfo v-if="needUnlock" warn>{{ i18n.ts._heartlink.searchNeedUnlock }}</MkInfo>

	<div v-if="indexingOlder" :class="$style.indexStatus">
		<MkLoading :em="true"/> {{ i18n.ts._heartlink.searchingOlderEncrypted }}
	</div>

	<MkFoldableSection v-if="searched">
		<template #header>{{ i18n.ts.searchResult }}</template>

		<div v-if="searchResults.length > 0" class="_gaps_s">
			<div v-for="message in searchResults" :key="message.id" :class="$style.searchResultItem">
				<XMessage :message="message" :isSearchResult="true" :roomName="message.toRoomId ? roomLabel(message.toRoom).name : undefined"/>
			</div>
		</div>
		<MkResult v-else-if="!searchError" type="notFound"/>
		<MkButton v-if="hasMore" :disabled="loading" @click="loadMore">{{ i18n.ts.loadMore }}</MkButton>
	</MkFoldableSection>
</div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { entities } from 'misskey-js';
import type { Result } from '@/utility/heartlink/operations.js';
import { toBase64Url } from '@trekker-camp/heartlink-crypto';
import XMessage from './XMessage.vue';
import type { DmMode } from './room.vue';
import MkButton from '@/components/MkButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { openHeartlinkDialog, heartlinkError } from '@/utility/heartlink/access.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { useRoomLabels } from '@/utility/heartlink/room-labels.js';
import MkInput from '@/components/MkInput.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';

const $i = ensureSignin();

const props = defineProps<{
	userId?: string;
	dmMode?: DmMode;
	roomId?: string;
	roomProtocolVersion?: number;
}>();

const searchQuery = ref('');
const searched = ref(false);
const needUnlock = ref(false);
const indexingOlder = ref(false);
const searchError = ref('');
const searchResults = ref<entities.ChatMessage[]>([]);
const roomLabel = useRoomLabels($i.id, () => searchResults.value.map(msg => msg.toRoom));
const loading = ref(false);
const hasMore = ref(false);
let pending: string[] = [];
let active: AbortController | undefined;
let encrypted = false;
let convId: string | null = null;

function clear() {
	active?.abort();
	active = undefined;
	encrypted = false;
	convId = null;
	pending = [];
	searchResults.value = [];
	searched.value = hasMore.value = loading.value = indexingOlder.value = needUnlock.value = false;
	searchError.value = '';
}

function checkAccess() {
	if (encrypted && (heartlinkRuntime.state.userId !== $i.id || heartlinkRuntime.state.status !== 'unlocked')) clear();
}

watch([searchQuery, () => props.userId, () => props.dmMode, () => props.roomId, () => props.roomProtocolVersion], clear);
onMounted(() => heartlinkRuntime.addEventListener('change', checkAccess));
onBeforeUnmount(() => {
	heartlinkRuntime.removeEventListener('change', checkAccess);
	clear();
});

async function loadMore() {
	if (!active || loading.value) return;
	const { signal } = active;
	loading.value = true;
	try {
		const end = searchResults.value.length + 30;
		while (pending.length && searchResults.value.length < end) {
			const found = await Promise.all(pending.splice(0, 6).map(async messageId => {
				try {
					// Check access at display time, including after a room leave or deletion.
					const msg = await misskeyApi('chat/messages/show', { messageId }, undefined, signal);
					if (signal.aborted || msg.id !== messageId || msg.deletedAt) return null;
					if (msg.encryptionVersion === 0) {
						if (props.roomId || msg.toRoomId || !msg.text?.toLowerCase().includes(searchQuery.value.trim().toLowerCase())) return null;
						if (props.userId && msg.fromUserId !== props.userId && msg.toUserId !== props.userId) return null;
						return msg;
					}
					if (!encrypted || msg.encryptionVersion !== 1 || (convId && msg.convId !== convId)) return null;
					const value = await heartlinkRuntime.decryptChatMessage(msg);
					if (value.verified && value.kind === 'message' && value.text) return { ...msg, text: value.text };
				} catch (error) {
					if (signal.aborted || (error as { code?: string }).code === 'NO_SUCH_MESSAGE') return null;
				}
				if (!signal.aborted) searchError.value = i18n.ts._heartlink.searchIncomplete;
				return null;
			}));
			if (signal.aborted) return;
			for (const msg of found) if (msg) searchResults.value.push(msg);
		}
		hasMore.value = pending.length > 0;
		searched.value = true;
	} finally {
		if (!signal.aborted) loading.value = false;
	}
}

async function plainMatches(query: string, signal: AbortSignal) {
	const ids: string[] = [];
	const needle = query.toLowerCase();
	let untilId: string | undefined;
	do {
		const page: entities.HeartlinkDmPlainHistoryResponse = await misskeyApi('heartlink/dm/plain-history', { userId: props.userId, untilId }, undefined, signal);
		if (signal.aborted) return [];
		for (const item of page) if (item.text?.toLowerCase().includes(needle)) ids.push(item.id);
		if (page.length < 100) break;
		untilId = page.at(-1)?.id;
	} while (untilId);
	return ids;
}

async function search() {
	const query = searchQuery.value.trim();
	if (!query) return;
	clear();
	active = new AbortController();
	const { signal } = active;
	try {
		if (props.roomId && props.roomProtocolVersion === 0) {
			const found = await misskeyApi('chat/messages/search', { query, roomId: props.roomId, limit: 30 });
			if (signal.aborted) return;
			searchResults.value = found;
			searched.value = true;
			return;
		}
		indexingOlder.value = true;
		let plain: string[] = [];
		if (!props.roomId) {
			try {
				plain = await plainMatches(query, signal);
			} catch {
				if (signal.aborted) return;
				searchError.value = i18n.ts._heartlink.searchIncomplete;
			}
			if (signal.aborted) return;
		}
		// Reading and searching an incoming request must not require setting up a PIN.
		const requestOnly = props.dmMode === 'request' || props.dmMode === 'reply';
		const mode = requestOnly ? 'setup' : await heartlinkRuntime.accessMode($i.id);
		if (signal.aborted) return;
		const skipSetup = !props.roomId && mode === 'setup';
		const ready = mode === 'unlocked' || (!skipSetup && await openHeartlinkDialog($i.id, mode));
		if (signal.aborted) return;
		if (!ready) {
			needUnlock.value = !skipSetup;
			pending = plain;
			await loadMore();
			return;
		}
		encrypted = true;
		const options = { signal, priority: 'background' as const };
		const bytes = props.userId ? await heartlinkRuntime.call('computeDmConvId', [$i.id, props.userId], options)
			: props.roomId ? await heartlinkRuntime.call('computeRoomConvId', [props.roomId], options) : null;
		if (signal.aborted) return;
		convId = bytes ? toBase64Url(bytes) : null;
		let cursor: string | undefined;
		let incomplete = false;
		try {
			do {
				const page: Result<'syncSearchPage'> = await heartlinkRuntime.call('syncSearchPage', [convId, cursor, !incomplete], options);
				if (signal.aborted) return;
				incomplete ||= page.incomplete;
				cursor = page.next ?? undefined;
			} while (cursor);
		} catch {
			if (signal.aborted) return;
			incomplete = true;
		}
		if (incomplete) searchError.value = i18n.ts._heartlink.searchIncomplete;
		const hits = await heartlinkRuntime.call('search', [convId, query], options);
		if (signal.aborted) return;
		pending = [...new Set([...plain, ...hits.map(hit => hit.messageId)])];
		if (!convId || plain.length) pending.sort().reverse();
		await loadMore();
	} catch (error) {
		if (!signal.aborted) searchError.value = encrypted ? heartlinkError(error) : i18n.ts.somethingHappened;
	} finally {
		if (!signal.aborted) indexingOlder.value = false;
	}
}
</script>

<style lang="scss" module>
.searchResultItem {
	padding: 12px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 12px;
}

.indexStatus {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 0.85em;
	opacity: 0.8;
}
</style>

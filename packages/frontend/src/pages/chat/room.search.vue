<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<MkInput
		v-model="searchQuery"
		:placeholder="i18n.ts._chat.searchMessages"
		type="search"
		@enter="search()"
	>
		<template #prefix><i class="ti ti-search"></i></template>
	</MkInput>

	<MkButton primary rounded @click="search">{{ i18n.ts.search }}</MkButton>

	<div v-if="indexingOlder" :class="$style.indexStatus">
		<MkLoading :em="true"/> {{ i18n.ts._heartlink.searchingOlderEncrypted }}
	</div>

	<MkFoldableSection v-if="searched">
		<template #header>{{ i18n.ts.searchResult }}</template>

		<div v-if="searchResults.length > 0" class="_gaps_s">
			<div v-for="message in searchResults" :key="message.id" :class="$style.searchResultItem">
				<XMessage :message="message" :user="message.fromUser" :isSearchResult="true"/>
			</div>
		</div>
		<MkResult v-else type="notFound"/>
	</MkFoldableSection>
</div>
</template>

<script lang="ts" setup>
import { ref } from 'vue';
import * as Misskey from 'misskey-js';
import { toBase64Url } from '@trekker-camp/heartlink-crypto';
import XMessage from './XMessage.vue';
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import MkInput from '@/components/MkInput.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';

const $i = ensureSignin();

const props = defineProps<{
	userId?: string;
	roomId?: string;
}>();

const searchQuery = ref('');
const searched = ref(false);
const indexingOlder = ref(false);
const searchResults = ref<Misskey.entities.ChatMessage[]>([]);

async function search() {
	const query = searchQuery.value.trim();
	if (!query) return;

	const localIds = new Set<string>();
	let usedLocalIndex = false;
	try {
		await heartlinkRuntime.unlock($i.id);
		if (heartlinkRuntime.state.status === 'unlocked' && (props.userId || props.roomId)) {
			const convBytes = props.userId
				? await heartlinkRuntime.call('computeDmConvId', [$i.id, props.userId])
				: await heartlinkRuntime.call('computeRoomConvId', [props.roomId!]);
			const convKey = toBase64Url(convBytes);
			const progress = await heartlinkRuntime.call('indexProgress', [convKey]);
			indexingOlder.value = progress != null && progress.isIndexingOlder;
			const hits = await heartlinkRuntime.call('search', [convKey, query]);
			for (const hit of hits) localIds.add(hit.messageId);
			usedLocalIndex = true;
		}
	} catch {
		indexingOlder.value = false;
	}

	const seen = new Set<string>();
	const merged: Misskey.entities.ChatMessage[] = [];

	if (!usedLocalIndex) {
		const legacyRes = await misskeyApi('chat/messages/search', {
			query,
			roomId: props.roomId,
			userId: props.userId,
		}).catch(() => [] as Misskey.entities.ChatMessage[]);

		for (const msg of legacyRes) {
			if (!seen.has(msg.id)) {
				seen.add(msg.id);
				merged.push(msg);
			}
		}
	}

	for (const id of localIds) {
		if (seen.has(id)) continue;
		const shown = await misskeyApi('chat/messages/show', { messageId: id }).catch(() => null);
		if (shown) {
			seen.add(shown.id);
			const raw = shown as unknown as Parameters<typeof heartlinkRuntime.decryptChatMessage>[0];
			if (raw.encryptionVersion === 1 && raw.wire) {
				const decrypted = await heartlinkRuntime.decryptChatMessage(raw).catch(() => null);
				merged.push({ ...shown, text: decrypted?.verified ? (decrypted.text ?? null) : i18n.ts._heartlink.unableToDecrypt });
			} else {
				merged.push(shown);
			}
		}
	}

	searchResults.value = merged;
	searched.value = true;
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

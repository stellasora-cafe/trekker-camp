<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<MkButton v-if="$i.policies.chatAvailability === 'available'" primary gradate rounded :class="$style.start" @click="start"><i class="ti ti-plus"></i> {{ i18n.ts.startChat }}</MkButton>

	<MkInfo v-else>{{ $i.policies.chatAvailability === 'readonly' ? i18n.ts._chat.chatIsReadOnlyForThisAccountOrServer : i18n.ts._chat.chatNotAvailableForThisAccountOrServer }}</MkInfo>

	<MkInfo v-if="storageMode === 'memory_only'" warn>{{ i18n.ts._heartlink.memoryOnlyWarning }}</MkInfo>

	<MkAd :preferForms="['horizontal', 'horizontal-big']"/>

	<MkInput
		v-model="searchQuery"
		:placeholder="i18n.ts._chat.searchMessages"
		type="search"
	>
		<template #prefix><i class="ti ti-search"></i></template>
	</MkInput>

	<MkButton v-if="searchQuery.length > 0" primary rounded @click="search">{{ i18n.ts.search }}</MkButton>

	<MkInfo v-if="searchNeedUnlock" warn>{{ i18n.ts._heartlink.searchNeedUnlock }}</MkInfo>

	<MkFoldableSection v-if="searched">
		<template #header>{{ i18n.ts.searchResult }}</template>

		<div class="_gaps_s">
			<div v-for="message in searchResults" :key="message.id" :class="$style.searchResultItem">
				<XMessage :message="message" :isSearchResult="true"/>
			</div>
		</div>
	</MkFoldableSection>

	<MkFoldableSection>
		<template #header>{{ i18n.ts._chat.history }}</template>

		<MkChatHistories/>
	</MkFoldableSection>
</div>
</template>

<script lang="ts" setup>
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import { toBase64Url } from '@trekker-camp/heartlink-crypto';
import { useInterval } from '@@/js/use-interval.js';
import XMessage from './XMessage.vue';
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { ensureSignin } from '@/i.js';
import { useRouter } from '@/router.js';
import * as os from '@/os.js';
import { updateCurrentAccount } from '@/accounts.js';
import MkInput from '@/components/MkInput.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';
import MkInfo from '@/components/MkInfo.vue';
import MkChatHistories from '@/components/MkChatHistories.vue';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

const $i = ensureSignin();

const router = useRouter();

const searchQuery = ref('');
const searched = ref(false);
const searchNeedUnlock = ref(false);
const storageMode = ref(heartlinkRuntime.state.storageMode);
const searchResults = ref<Misskey.entities.ChatMessage[]>([]);

function syncStorageMode() {
	storageMode.value = heartlinkRuntime.state.storageMode;
}

function start(ev: PointerEvent) {
	os.popupMenu([{
		text: i18n.ts._chat.individualChat,
		caption: i18n.ts._chat.individualChat_description,
		icon: 'ti ti-user',
		action: () => { startUser(); },
	}, { type: 'divider' }, {
		type: 'parent',
		text: i18n.ts._chat.roomChat,
		caption: i18n.ts._chat.roomChat_description,
		icon: 'ti ti-users-group',
		children: [{
			text: i18n.ts._chat.createRoom,
			icon: 'ti ti-plus',
			action: () => { createRoom(); },
		}],
	}], ev.currentTarget ?? ev.target);
}

async function startUser() {
	// TODO: localOnly は連合に対応したら消す
	os.selectUser({ localOnly: true }).then(user => {
		router.push('/chat/user/:userId', {
			params: {
				userId: user.id,
			},
		});
	});
}

async function createRoom() {
	const { canceled, result } = await os.inputText({
		title: i18n.ts.name,
		minLength: 1,
	});
	if (canceled) return;

	await heartlinkRuntime.unlock($i.id).catch(() => {});
	if (heartlinkRuntime.state.status !== 'unlocked') {
		const hasCloud = await misskeyApi('heartlink/directory/get', { userId: $i.id }).then(() => true).catch(() => false);
		const unlocked = await new Promise<boolean>((resolve) => {
			void os.popupAsyncWithDialog(import('@/components/HeartlinkPinModal.vue').then(x => x.default), {
				mode: hasCloud && !heartlinkRuntime.state.hasPendingOnboarding ? 'unlock' : 'setup',
			}, {
				done: () => resolve(true),
				canceled: () => resolve(false),
				closed: () => resolve(heartlinkRuntime.state.status === 'unlocked'),
			}).then(({ dispose }) => {
				// dispose handled by modal close
				void dispose;
			});
		});
		if (!unlocked) return;
	}

	const room = await heartlinkRuntime.createEncryptedRoom({
		name: result,
		description: '',
		historyVisibleToNewMembers: true,
	});

	router.push('/chat/room/:roomId', {
		params: {
			roomId: room.id,
		},
	});
}

let searchGeneration = 0;

async function search() {
	const query = searchQuery.value.trim();
	if (!query) return;

	const gen = ++searchGeneration;
	searchNeedUnlock.value = false;
	await heartlinkRuntime.unlock($i.id).catch(() => {});
	if (gen !== searchGeneration) return;
	syncStorageMode();
	if (heartlinkRuntime.state.status === 'unlocked') {
		const histories = await misskeyApi('chat/history', { limit: 50 }).catch(() => []);
		if (gen !== searchGeneration) return;
		const hitIds = new Set<string>();
		for (const item of histories) {
			if (gen !== searchGeneration) return;
			const convBytes = item.toRoomId
				? await heartlinkRuntime.call('computeRoomConvId', [item.toRoomId])
				: await heartlinkRuntime.call('computeDmConvId', [$i.id, item.fromUserId === $i.id ? item.toUserId! : item.fromUserId]);
			const hits = await heartlinkRuntime.call('search', [toBase64Url(convBytes), query]).catch(() => []);
			for (const h of hits) hitIds.add(h.messageId);
		}
		const ids = [...hitIds];
		const found: Misskey.entities.ChatMessage[] = [];
		const BATCH_SIZE = 6;
		for (let i = 0; i < ids.length; i += BATCH_SIZE) {
			if (gen !== searchGeneration) return;
			const batch = ids.slice(i, i + BATCH_SIZE);
			const fetched = await Promise.all(batch.map(async id => {
				const shown = await misskeyApi('chat/messages/show', { messageId: id }).catch(() => null);
				if (!shown) return null;
				const raw = shown as unknown as Parameters<typeof heartlinkRuntime.decryptChatMessage>[0];
				if (raw.encryptionVersion === 1 && raw.wire) {
					const dec = await heartlinkRuntime.decryptChatMessage(raw).catch(() => null);
					return { ...shown, text: dec?.verified ? (dec.text ?? null) : i18n.ts._heartlink.unableToDecrypt };
				}
				return shown;
			}));
			if (gen !== searchGeneration) return;
			for (const item of fetched) {
				if (item) found.push(item);
			}
		}
		if (gen !== searchGeneration) return;
		searchResults.value = found;
		searched.value = true;
		return;
	}

	searchNeedUnlock.value = true;
	searchResults.value = [];
	searched.value = false;
}

onMounted(() => {
	heartlinkRuntime.addEventListener('change', syncStorageMode);
	syncStorageMode();
	updateCurrentAccount({ hasUnreadChatMessages: false });
});

onBeforeUnmount(() => {
	heartlinkRuntime.removeEventListener('change', syncStorageMode);
});
</script>

<style lang="scss" module>
.start {
	margin: 0 auto;
}

.searchResultItem {
	padding: 12px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 12px;
}
</style>

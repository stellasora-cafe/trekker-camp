<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<div v-if="invitations.length > 0" class="_gaps_s">
		<MkFolder v-for="invitation in invitations" :key="invitation.id" :defaultOpen="true">
			<template #icon><i class="ti ti-users-group"></i></template>
			<template #label>{{ invitation.room.name || i18n.ts._chat.roomChat }}</template>
			<template #suffix><MkTime :time="invitation.createdAt"/></template>
			<template #footer>
				<div class="_buttons">
					<MkButton primary @click="join(invitation)"><i class="ti ti-plus"></i> {{ i18n.ts._chat.join }}</MkButton>
					<MkButton danger @click="ignore(invitation)"><i class="ti ti-x"></i> {{ i18n.ts._chat.ignore }}</MkButton>
				</div>
			</template>

			<div :class="$style.invitationBody">
				<MkAvatar :user="invitation.room.owner" :class="$style.invitationBodyAvatar" link/>
				<div style="flex: 1;" class="_gaps_s">
					<MkUserName :user="invitation.room.owner"/>
					<hr>
					<div>{{ invitation.room.description === '' ? i18n.ts.noDescription : invitation.room.description }}</div>
				</div>
			</div>
		</MkFolder>
	</div>
	<MkResult v-if="!fetching && invitations.length == 0" type="empty" :text="i18n.ts._chat.noInvitations"/>
	<MkLoading v-if="fetching"/>
</div>
</template>

<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { useRouter } from '@/router.js';
import * as os from '@/os.js';
import MkFolder from '@/components/MkFolder.vue';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

const $i = ensureSignin();
const router = useRouter();

const fetching = ref(true);
const invitations = ref<Misskey.entities.ChatRoomInvitation[]>([]);

async function fetchInvitations() {
	fetching.value = true;

	const res = await misskeyApi('chat/rooms/invitations/inbox');

	invitations.value = res;

	fetching.value = false;
}

async function join(invitation: Misskey.entities.ChatRoomInvitation) {
	if ((invitation.room as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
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
					void dispose;
				});
			});
			if (!unlocked) return;
		}
		try {
			await heartlinkRuntime.joinEncryptedRoom(invitation.room.id, invitation.id);
		} catch (err) {
			const text = err instanceof Error ? err.message : i18n.ts.somethingHappened;
			os.alert({ type: 'error', text });
			return;
		}
	} else {
		await misskeyApi('chat/rooms/join', {
			roomId: invitation.room.id,
		});
	}

	router.push('/chat/room/:roomId', {
		params: {
			roomId: invitation.room.id,
		},
	});
}

async function ignore(invitation: Misskey.entities.ChatRoomInvitation) {
	await misskeyApi('chat/rooms/invitations/ignore', {
		roomId: invitation.room.id,
	});

	invitations.value = invitations.value.filter(i => i.id !== invitation.id);
}

onMounted(() => {
	fetchInvitations();
});
</script>

<style lang="scss" module>
.invitationBody {
	display: flex;
	align-items: center;
}

.invitationBodyAvatar {
	margin-right: 12px;
	width: 45px;
	height: 45px;
}
</style>

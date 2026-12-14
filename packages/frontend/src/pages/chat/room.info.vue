<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<MkButton v-if="locked" primary @click="ensureHeartlinkUnlocked($i.id)">{{ i18n.ts._heartlink.readonlyUnlockNow }}</MkButton>
	<MkInput v-model="name_" :disabled="!isOwner || locked || busy">
		<template #label>{{ i18n.ts.name }}</template>
	</MkInput>

	<MkTextarea v-model="description_" :disabled="!isOwner || locked || busy">
		<template #label>{{ i18n.ts.description }}</template>
	</MkTextarea>

	<MkSwitch v-if="isOwner && isEncryptedRoom" v-model="historyVisibleToNewMembers" :disabled="locked || busy">
		<template #label>{{ i18n.ts._heartlink.roomHistoryVisible }}</template>
		<template #caption>{{ i18n.ts._heartlink.roomHistoryVisibleCaption }}</template>
	</MkSwitch>

	<MkButton v-if="isOwner" primary :disabled="locked || busy || !name_.trim()" @click="save">{{ i18n.ts.save }}</MkButton>

	<hr>

	<MkButton v-if="isOwner || ($i.isAdmin || $i.isModerator)" danger :disabled="busy" @click="del">{{ i18n.ts._chat.deleteRoom }}</MkButton>

	<MkSwitch v-if="!isOwner" v-model="isMuted">
		<template #label>{{ i18n.ts._chat.muteThisRoom }}</template>
	</MkSwitch>
</div>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { ensureSignin } from '@/i.js';
import MkInput from '@/components/MkInput.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import MkSwitch from '@/components/MkSwitch.vue';
import { useRouter } from '@/router.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';
import { ensureHeartlinkUnlocked, heartlinkError, useHeartlinkAccess } from '@/utility/heartlink/access.js';

const router = useRouter();
const $i = ensureSignin();

const props = defineProps<{
	room: Misskey.entities.ChatRoom;
}>();

const isOwner = computed(() => {
	return props.room.ownerId === $i.id;
});

const emit = defineEmits<{ updated: [] }>();
const isEncryptedRoom = computed(() => props.room.protocolVersion === 1);
const { access } = useHeartlinkAccess($i.id, () => isEncryptedRoom.value);
const locked = computed(() => isEncryptedRoom.value && access.value !== 'unlocked');
const busy = ref(false);

const name_ = ref(props.room.name);
const description_ = ref(props.room.description);
const historyVisibleToNewMembers = ref(props.room.historyVisibleToNewMembers ?? true);

watch(locked, unavailable => {
	name_.value = unavailable ? '' : props.room.name;
	description_.value = unavailable ? '' : props.room.description;
	historyVisibleToNewMembers.value = props.room.historyVisibleToNewMembers ?? true;
}, { immediate: true });
watch(() => props.room.name, (v, previous) => {
	if (!locked.value && name_.value === previous) name_.value = v;
});
watch(() => props.room.description, (v, previous) => {
	if (!locked.value && description_.value === previous) description_.value = v;
});
watch(() => props.room.historyVisibleToNewMembers, (v, previous) => {
	if (historyVisibleToNewMembers.value === previous) historyVisibleToNewMembers.value = v ?? true;
});

async function save() {
	if (busy.value || locked.value || !name_.value.trim()) return;
	busy.value = true;
	try {
		if (isEncryptedRoom.value) {
			await heartlinkRuntime.buildAndSubmitRoomUpdate(props.room.id, {
				name: name_.value,
				description: description_.value,
				historyVisibleToNewMembers: historyVisibleToNewMembers.value,
			});
			os.success();
		} else {
			await os.apiWithDialog('chat/rooms/update', { roomId: props.room.id, name: name_.value, description: description_.value });
		}
		emit('updated');
	} catch (error) {
		if (isEncryptedRoom.value) os.alert({ type: 'error', text: heartlinkError(error) });
	} finally {
		busy.value = false;
	}
}

async function del() {
	const { canceled } = await os.confirm({
		type: 'warning',
		text: i18n.tsx.deleteAreYouSure({ x: name_.value }),
	});
	if (canceled) return;

	busy.value = true;
	try {
		if (isEncryptedRoom.value) {
			if (!await ensureHeartlinkUnlocked($i.id)) return;
			await heartlinkRuntime.call('terminateEncryptedRoom', [props.room.id]);
		} else {
			await os.apiWithDialog('chat/rooms/delete', { roomId: props.room.id });
		}
		router.push('/chat');
	} catch (error) {
		if (isEncryptedRoom.value) os.alert({ type: 'error', text: heartlinkError(error) });
	} finally {
		busy.value = false;
	}
}

const isMuted = ref(props.room.isMuted ?? false);

watch(isMuted, async () => {
	await os.apiWithDialog('chat/rooms/mute', {
		roomId: props.room.id,
		mute: isMuted.value,
	});
});
</script>

<style lang="scss" module>
.membership {
	display: flex;
}

.membershipBody {
	flex: 1;
	min-width: 0;
	margin-right: 8px;

	&:hover {
		text-decoration: none;
	}
}
</style>

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkA :to="`/chat/room/${room.id}`" class="_panel _gaps_s" :class="$style.root">
	<div :class="$style.header">
		<div style="font-weight: bold;">{{ displayName }}</div>
		<MkAvatar :user="room.owner" :link="false" :class="$style.headerAvatar"/>
	</div>
	<hr>
	<div>{{ displayDescription }}</div>
</MkA>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import { ensureSignin } from '@/i.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

const $i = ensureSignin();

const props = defineProps<{
	room: Misskey.entities.ChatRoom;
}>();

const decryptedName = ref<string | null>(null);
const decryptedDescription = ref<string | null>(null);

const displayName = computed(() => decryptedName.value ?? props.room.name);
const displayDescription = computed(() => decryptedDescription.value ?? props.room.description);

onMounted(() => {
	if ((props.room as Misskey.entities.ChatRoom & { protocolVersion?: number }).protocolVersion === 1) {
		void heartlinkRuntime.unlock($i.id)
			.then(() => heartlinkRuntime.decryptRoomInfo(props.room.id))
			.then(meta => {
				decryptedName.value = meta.name;
				decryptedDescription.value = meta.description;
			})
			.catch(() => {});
	}
});
</script>

<style lang="scss" module>
.root {
	padding: 16px;
}

.header {
	display: flex;
	align-items: center;
}

.headerAvatar {
	width: 30px;
	height: 30px;
	margin-left: auto;
}
</style>

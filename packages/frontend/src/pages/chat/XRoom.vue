<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkA :to="`/chat/room/${room.id}`" class="_panel _gaps_s" :class="$style.root">
	<div :class="$style.header">
		<div style="font-weight: bold;">{{ roomLabel(room).name }}</div>
		<MkAvatar :user="room.owner" :link="false" :class="$style.headerAvatar"/>
	</div>
	<template v-if="roomLabel(room).description">
		<hr>
		<div>{{ roomLabel(room).description }}</div>
	</template>
</MkA>
</template>

<script lang="ts" setup>
import type * as Misskey from 'misskey-js';
import { ensureSignin } from '@/i.js';
import { useRoomLabels } from '@/utility/heartlink/room-labels.js';

const $i = ensureSignin();

const props = defineProps<{
	room: Misskey.entities.ChatRoom;
}>();

const roomLabel = useRoomLabels($i.id, () => [props.room]);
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

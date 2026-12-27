<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div class="_spacer" style="--MI_SPACER-w: 720px">
		<GameProfiles :key="userId + '/' + cardId" :userId="userId" :cardId="cardId"/>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import GameProfiles from './game-profiles.vue';
import { definePage } from '@/page.js';
import { i18n } from '@/i18n.js';

defineProps<{ userId: string; cardId: string }>();
definePage(() => ({ title: i18n.ts._gameProfile.title, icon: 'ti ti-id-badge-2' }));
</script>

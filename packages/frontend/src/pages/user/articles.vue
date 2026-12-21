<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_spacer" style="--MI_SPACER-w: 800px;">
	<MkPagination :paginator="paginator">
		<template #default="{ items }">
			<MkArticleCard v-for="article in (items as entities.Note[])" :key="article.id" :note="article"/>
		</template>
	</MkPagination>
</div>
</template>

<script lang="ts" setup>
import { markRaw } from 'vue';
import type { entities } from 'misskey-js';
import MkPagination from '@/components/MkPagination.vue';
import MkArticleCard from '@/components/MkArticleCard.vue';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{ user: entities.UserDetailed }>();
const paginator = markRaw(new Paginator('users/notes', {
	limit: 10,
	params: { userId: props.user.id, withArticlesOnly: true },
}));
</script>

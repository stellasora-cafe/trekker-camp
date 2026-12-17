<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-appear="load" :class="$style.embed">
	<MkLoading v-if="!loaded"/>
	<MkNoteSimple v-else-if="note && !note.isHidden" :note="note"/>
	<MkA v-else :to="`/notes/${noteId}`" class="_link">{{ i18n.ts._article.missingArticle }}</MkA>
</div>
</template>

<script lang="ts" setup>
import { shallowRef, ref } from 'vue';
import type { entities } from 'misskey-js';
import MkNoteSimple from '@/components/MkNoteSimple.vue';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';

const props = defineProps<{ noteId: string }>();
const note = shallowRef<entities.Note>();
const loaded = ref(false);
let requested = false;

async function load() {
	if (requested) return;
	requested = true;
	try {
		note.value = await misskeyApi('notes/show', { noteId: props.noteId });
	} catch {
		note.value = undefined;
	} finally {
		loaded.value = true;
	}
}
</script>

<style lang="scss" module>
.embed {
	margin-block: 1em;
	padding: var(--MI-margin);
	border-radius: var(--MI-radius);
	border: 1px solid var(--MI_THEME-divider);
	font-size: 0.9em;
	line-height: 1.5;
}
</style>

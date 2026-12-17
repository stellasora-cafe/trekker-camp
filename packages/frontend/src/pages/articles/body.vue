<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<article class="_selectable" :class="$style.root" :data-article-loaded="visible.length / parts.length">
	<div v-if="intro" :class="$style.intro"><Mfm :text="intro" :author="user" :emojiUrls="emojis"/></div>
	<MkMediaList v-if="cover" :class="$style.cover" :mediaList="[cover]" :user="user"/>
	<h1 :class="$style.title">{{ title || i18n.ts._article.untitled }}</h1>
	<slot name="byline" :time="time">
		<div :class="$style.time">{{ time }}</div>
	</slot>
	<div v-for="(part, i) in visible" :key="i" :class="$style.part" :data-article-paragraph="i">
		<PotentialStrip v-if="part.potentials" :row="part.potentials"/>
		<EmbeddedNote v-else-if="part.postId" :key="part.postId" :noteId="part.postId"/>
		<div v-else-if="part.media" v-appear="() => { loaded.add(i); }" :class="$style.media" :style="{ aspectRatio: (part.media.properties.width || 16) + ' / ' + (part.media.properties.height || 9) }">
			<MkMediaList v-if="loaded.has(i)" :mediaList="[part.media]" :user="user"/>
		</div>
		<component
			:is="part.kind === 'heading' ? 'h2' : part.kind === 'subheading' ? 'h3' : part.kind === 'quote' ? 'blockquote' : 'div'"
			v-else
			:class="[$style.line, $style[part.kind]]"
			:style="{ marginInlineStart: part.indent * 1.5 + 'em' }"
		>
			<span v-if="part.kind === 'bullet' || part.kind === 'ordered'" :class="$style.marker">{{ part.kind === 'bullet' ? '•' : part.number + '.' }}</span>
			<div v-if="part.image && !loaded.has(i)" :key="i" v-appear="() => { loaded.add(i); }" :class="$style.placeholder"></div>
			<Mfm
				v-else-if="part.nodes.length"
				:text="part.source"
				:parsedNodes="part.nodes"
				:author="user"
				:files="orderedFiles"
				:emojiUrls="emojis"
				nyaize="respect"
				:enableEmojiMenu="true"
				:enableEmojiMenuReaction="true"
			/>
			<br v-else/>
		</component>
	</div>
	<button v-if="count < parts.length" :key="count" v-appear="more" class="_textButton" @click="more">{{ i18n.ts.loadMore }}</button>
	<template v-else>
		<MkMediaList v-if="extra.length" :mediaList="extra" :user="user"/>
		<slot name="end"></slot>
	</template>
</article>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, ref, reactive, watch } from 'vue';
import * as mfm from 'mfm-js';
import type { entities } from 'misskey-js';
import { url } from '@@/js/config.js';
import { getInlineImageIndices } from '@@/js/mfm-inline-image.js';
import MkMediaList from '@/components/MkMediaList.vue';
import { articleBlocks, articlePostId } from '@/utility/article-mfm.js';
import type { ArticleBlock } from '@/utility/article-mfm.js';
import { i18n } from '@/i18n.js';
import EmbeddedNote from './embedded-note.vue';
import { parsePotentials } from './potential.js';

const PotentialStrip = defineAsyncComponent(() => import('./potential-strip.vue'));

const props = defineProps<{
	title: string;
	intro?: string;
	body: string;
	files: entities.DriveFile[];
	fileIds: string[];
	coverId: string | null;
	user: entities.UserLite;
	emojis?: Record<string, string>;
}>();

const cover = computed(() => props.files.find(file => file.id === props.coverId));
const orderedFiles = computed(() => {
	const byId = new Map(props.files.map(file => [file.id, file]));
	const ordered = new Array<entities.DriveFile>(props.fileIds.length);
	props.fileIds.forEach((id, index) => {
		const file = byId.get(id);
		if (file) ordered[index] = file;
	});
	return ordered;
});
const extra = computed(() => {
	const inBody = new Set(getInlineImageIndices(props.body));
	return orderedFiles.value.filter((file, index) => file.id !== props.coverId && !inBody.has(index + 1));
});

const loaded = reactive(new Set<number>());
const count = ref(60);

function blockMedia(nodes: mfm.MfmNode[]) {
	const node = nodes[0];
	if (nodes.length !== 1 || node.type !== 'fn' || node.props.name !== 'img' || node.children[0]?.type !== 'text') return;
	return orderedFiles.value[Number(node.children[0].props.text) - 1];
}

// Typing next to a card in the visual editor must not turn its reference into text.
function splitCardRows(block: ArticleBlock): ArticleBlock[] {
	if (block.nodes.length < 2) return [block];
	const result: ArticleBlock[] = [];
	let start = 0;
	block.nodes.forEach((node, index) => {
		if (node.type !== 'fn' || node.props.name !== 'potentials') return;
		if (index > start) result.push({ ...block, nodes: block.nodes.slice(start, index) });
		result.push({ ...block, nodes: [node] });
		start = index + 1;
	});
	if (!start) return [block];
	if (start < block.nodes.length) result.push({ ...block, nodes: block.nodes.slice(start) });
	return result;
}

const parts = computed(() => articleBlocks(props.body).flatMap(splitCardRows).map(block => ({
	potentials: block.nodes.length === 1 ? parsePotentials(block.nodes[0]) : null,
	media: blockMedia(block.nodes),
	...block,
	source: mfm.toString(block.nodes),
	postId: articlePostId(block, url),
	image: block.nodes.some(node => node.type === 'fn' && node.props.name === 'img'),
})));
const visible = computed(() => parts.value.slice(0, count.value));
const time = computed(() => {
	let characters = 0;
	let words = 0;
	for (const part of parts.value) {
		if (part.media || part.potentials) continue;
		mfm.inspect(part.nodes, node => {
			const text = node.type === 'text' ? node.props.text
				: node.type === 'inlineCode' || node.type === 'blockCode' ? node.props.code : '';
			const rest = text.replace(/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]/gu, () => {
				characters++;
				return ' ';
			});
			words += rest.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
		});
	}
	return i18n.tsx._article.minutes({ n: Math.max(1, Math.ceil(characters / 350 + words / 225)) });
});

function more() {
	count.value += 60;
}

watch(() => props.body, () => {
	count.value = 60;
	loaded.clear();
});
</script>

<style lang="scss" module>
.root {
	margin-inline: auto;
	max-width: 600px;
	font-size: max(16px, 1rem);
	font-weight: normal;
	line-height: 1.6;
	white-space: normal;
	overflow-wrap: anywhere;
}

.intro { margin: 0 0 12px; line-height: 1.5; }
.cover, .media {
	overflow: hidden;
	background: var(--MI_THEME-bg);
	border-radius: 16px;
	width: 100%;
}

.cover {
	aspect-ratio: 5 / 2;
	margin-bottom: 24px;
	img { object-fit: cover; }
}

.media {
	margin-block: 24px;
	> div { height: 100%; }
}

.cover, .media > div {
	> div, > div > div, > div > div > div {
		height: 100%;
		min-height: 0 !important;
		max-height: none !important;
		aspect-ratio: auto !important;
		grid-template-columns: minmax(0, 1fr) !important;
		border-radius: 0;
	}
}

.title, .heading, .subheading {
	font-weight: 600;
	line-height: 1.35;
	letter-spacing: -0.01em;
}

.title {
	font-size: 1.625em;
	line-height: 1.25;
	margin: 0;
	text-align: center;
	text-wrap: balance;
}

.time {
	font-size: 14px;
	margin: 10px 0 28px;
	text-align: center;
	opacity: 0.72;
}

.heading { font-size: 1.35em; margin: 32px 0 12px; }
.subheading { font-size: 1.065em; margin: 28px 0 8px; }
.paragraph, .code { margin-block: 0 16px; }
.line, .part { min-width: 0; }
.quote {
	margin: 24px 0;
	padding-inline-start: 16px;
	border-inline-start: 2px solid var(--MI_THEME-accent);
	font-style: italic;
}

.ordered, .bullet {
	display: grid;
	grid-template-columns: 1.8em minmax(0, 1fr);
	margin-block: 0.2em;
}
.marker { font-weight: 600; }
.placeholder { height: 180px; background: var(--MI_THEME-bg); border-radius: var(--MI-radius); }
</style>

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.compose">
	<header :class="$style.top">
		<button v-tooltip="t.back" type="button" class="_button" :class="$style.tool" :aria-label="t.back" :disabled="busy" @click="back"><i class="ti ti-arrow-left"></i></button>
		<button v-tooltip="expanded ? t.collapse : t.expand" type="button" class="_button" :class="[$style.tool, $style.expand]" :aria-label="expanded ? t.collapse : t.expand" @click="emit('expand')">
			<i :class="expanded ? 'ti ti-arrows-minimize' : 'ti ti-arrows-maximize'"></i>
		</button>
		<template v-if="ready">
			<button v-tooltip="status || i18n.ts.save" type="button" class="_button" :class="[$style.save, { [$style.warn]: warning }]" :aria-label="i18n.ts.save" :disabled="busy || conflicted" @click="save">
				<i :class="warning ? 'ti ti-cloud-off' : status === t.saved ? 'ti ti-cloud-check' : 'ti ti-cloud-upload'"></i>
				<span role="status">{{ status || i18n.ts.save }}</span>
			</button>
			<div :class="[$style.counter, { [$style.warn]: length > articleLimit }]">{{ length.toLocaleString() }}<span> / {{ articleLimit.toLocaleString() }}</span></div>
			<button type="button" class="_button" :class="$style.preview" :disabled="busy" @click="togglePreview">{{ preview ? i18n.ts.edit : i18n.ts.preview }}</button>
			<MkButton v-if="conflicted" primary rounded small :disabled="busy || uploading || length > articleLimit" @click="saveCopy">{{ t.saveCopy }}</MkButton>
			<MkButton v-else primary rounded small :disabled="busy || uploading || !valid" @click="review = true">{{ form.sourceId ? i18n.ts._noteEdit.save : i18n.ts.publish }}</MkButton>
		</template>
	</header>
	<MkError v-if="error" @retry="restore"/>
	<MkLoading v-else-if="!ready"/>
	<template v-else>
		<div v-if="conflicted" :class="$style.notice" role="alert">{{ sourceConflict ? t.sourceConflict : t.draftConflict }} {{ status }}</div>
		<div v-else-if="warning || uploading || length > articleLimit || missing" :class="$style.notice" role="status">
			{{ length > articleLimit ? t.full : missing ? t.missingMedia : uploading ? t.uploadInProgress : status }}
		</div>
		<div v-if="preview" :class="$style.read">
			<ArticleBody :title="form.title" :body="publication.body" :files="publication.files" :fileIds="publication.files.map(file => file.id)" :coverId="form.coverId" :user="user"/>
		</div>
		<RichEditor
			v-show="!preview" ref="editor" v-model="form.body" :files="form.files" :disabled="busy"
			@media="pickMedia" @upload="upload" @save="save"
		>
			<div :class="$style.lead">
				<div :class="$style.cover">
					<template v-if="cover">
						<MkImgWithBlurhash :class="$style.photo" :src="cover.thumbnailUrl ?? cover.url" :alt="cover.comment ?? ''" :hash="cover.blurhash"/>
						<div :class="$style.coverActions">
							<button v-tooltip="t.changeCover" type="button" class="_button" :aria-label="t.changeCover" :disabled="busy" @click="pickCover"><i class="ti ti-photo-edit"></i></button>
							<button v-tooltip="t.removeCover" type="button" class="_button" :aria-label="t.removeCover" :disabled="busy" @click="setCover(null)"><i class="ti ti-x"></i></button>
						</div>
					</template>
					<button v-else type="button" class="_button" :class="$style.addCover" :disabled="busy" @click="pickCover">
						<i class="ti ti-photo-plus"></i>
						<strong>{{ t.addCover }}</strong>
						<small>{{ t.coverHint }}</small>
					</button>
				</div>
				<textarea
					ref="title" v-model="form.title" :class="$style.title" :placeholder="t.title" :aria-label="t.title" rows="1" maxlength="100"
					:disabled="busy" @input="titleInput" @keydown="titleKeydown" @paste="pasteTitle"
				></textarea>
			</div>
		</RichEditor>
		<details v-if="form.files.length && !preview" :class="$style.files">
			<summary><i class="ti ti-chevron-right"></i> {{ t.attachments }} ({{ form.files.length }}/{{ articleFileLimit }})</summary>
			<div v-for="(file, index) in form.files" :key="file.id" :class="$style.file">
				<span>{{ index + 1 }}</span>
				<span class="_ellipsis">{{ file.name }}</span>
				<button type="button" class="_textButton" :disabled="busy" @click="insertFiles([file])">{{ t.insertAgain }}</button>
				<button type="button" class="_button" :class="$style.tool" :aria-label="i18n.ts.remove" :disabled="busy" @click="remove(file.id)"><i class="ti ti-x"></i></button>
			</div>
		</details>
		<footer v-if="!preview && id && !conflicted" :class="$style.bottom">
			<button type="button" class="_textButton" :disabled="busy" @click="discard">{{ i18n.ts._drafts.delete }}</button>
		</footer>
		<MkModalWindow v-if="review" ref="dialog" :width="460" :height="648" @click="closeReview" @close="closeReview" @esc="closeReview" @closed="review = false">
			<template #header>{{ form.sourceId ? t.edit : t.publishTitle }}</template>
			<div :class="$style.review" class="_gaps">
				<div :class="$style.summary">
					<strong>{{ form.title }}</strong>
					<small>{{ i18n.tsx._article.length({ n: length.toLocaleString() }) }}</small>
				</div>
				<label v-if="!form.sourceId" :class="$style.intro">
					<span>{{ t.intro }}</span>
					<textarea v-model="form.intro" rows="3" maxlength="280" :disabled="busy" :placeholder="t.introHint"></textarea>
				</label>
				<fieldset :class="$style.audience">
					<legend>{{ t.audience }}</legend>
					<label v-for="choice in availableChoices" :key="choice.value" :class="{ [$style.picked]: form.visibility === choice.value }">
						<i :class="choice.icon"></i>
						<span>
							<strong>{{ i18n.ts._visibility[choice.value] }}</strong>
							<small>{{ choice.description }}</small>
						</span>
						<input v-model="form.visibility" type="radio" name="articleVisibility" :value="choice.value" :disabled="busy">
					</label>
				</fieldset>
				<label :class="$style.cw">
					<i class="ti ti-eye-off"></i>
					<input v-model="form.cw" :placeholder="i18n.ts.useCw + ' · ' + i18n.ts.annotation" :aria-label="i18n.ts.useCw" maxlength="100" :disabled="busy">
				</label>
				<div class="_caption">{{ form.sourceId ? t.updateHint : t.publishHint }}</div>
			</div>
			<template #footer>
				<div :class="$style.actions">
					<MkButton rounded :disabled="busy" @click="closeReview">{{ i18n.ts.cancel }}</MkButton>
					<MkButton primary rounded :wait="busy" :disabled="!valid || busy" @click="publish">{{ form.sourceId ? i18n.ts._noteEdit.save : i18n.ts.publish }}</MkButton>
				</div>
			</template>
		</MkModalWindow>
	</template>
</div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, markRaw, nextTick, ref, useTemplateRef, watch } from 'vue';
import type { entities } from 'misskey-js';
import { getInlineImageIndices, buildIndexMap, inlineImageToken } from '@@/js/mfm-inline-image.js';
import { i18n } from '@/i18n.js';
import { globalEvents } from '@/events.js';
import { shareArticle } from './use-article-actions.js';
import { ensureSignin } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { selectFile } from '@/utility/drive.js';
import { articleCount, articleLimit, articleFileLimit, articleImages, remapArticleImages } from '@/utility/article-mfm.js';
import { useRouter } from '@/router.js';
import * as os from '@/os.js';
import MkButton from '@/components/MkButton.vue';
import MkModalWindow from '@/components/MkModalWindow.vue';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import ArticleBody from './body.vue';
import RichEditor from './rich-editor.vue';
import { articlePayload, isDraftConflict, publicationForm, useArticleDraft } from './draft.js';

const props = defineProps<{ draftKey: string; expanded: boolean }>();
const emit = defineEmits<{
	(ev: 'saved', draft: entities.NoteDraft): void;
	(ev: 'back'): void;
	(ev: 'expand'): void;
}>();
const user = ensureSignin();
const t = i18n.ts._article;
const router = useRouter();
const editor = useTemplateRef('editor');
const title = useTemplateRef('title');
const dialog = useTemplateRef('dialog');
const busy = ref(false);
const sourceConflict = ref(false);
const uploading = ref(false);
const preview = ref(false);
const review = ref(false);
const { form, id, articleRevision, conflicted, markConflict, ready, error, warning, status, restore, save, finish } = useArticleDraft(props.draftKey, draft => emit('saved', draft));
const cover = computed(() => form.value.files.find(file => file.id === form.value.coverId));
const ids = computed(() => form.value.files.map(f => f.id));
const length = computed(() => articleCount(form.value.body));
const publication = computed(() => publicationForm(form.value));
const missing = computed(() => {
	const invalid = (n: number) => n < 1 || n > ids.value.length;
	return getInlineImageIndices(form.value.body).some(invalid) && Array.from(articleImages(form.value.body).values()).some(invalid);
});
const valid = computed(() => !!form.value.title.trim() && !!form.value.body.trim() && length.value <= articleLimit && !missing.value);
const choices = [
	{ value: 'public', icon: 'ti ti-world', description: i18n.ts._visibility.publicDescription },
	{ value: 'home', icon: 'ti ti-home', description: i18n.ts._visibility.homeDescription },
	{ value: 'followers', icon: 'ti ti-lock', description: t.followersHint },
] as const;
const availableChoices = computed(() => choices.filter(choice => choice.value !== 'public' || user.policies.canPublicNote));

watch(conflicted, value => {
	if (value) dialog.value?.close();
});

watch(ready, async value => {
	if (value) {
		await nextTick();
		if (!form.value.title) title.value?.focus();
	}
});

function titleKeydown(event: KeyboardEvent) {
	if (event.isComposing) return;
	if (event.key === 'Enter') {
		event.preventDefault();
		editor.value?.focus();
	} else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
		event.preventDefault();
		void save();
	}
}

function titleInput() {
	form.value.title = form.value.title.replace(/[\r\n]+/g, ' ');
}

function pasteTitle(event: ClipboardEvent) {
	const text = event.clipboardData?.getData('text/plain');
	if (!text || !title.value) return;
	event.preventDefault();
	const el = title.value;
	const remaining = 100 - el.value.length + el.selectionEnd - el.selectionStart;
	el.setRangeText(text.replace(/[\r\n]+/g, ' ').slice(0, remaining), el.selectionStart, el.selectionEnd, 'end');
	form.value.title = el.value;
}

function togglePreview() {
	preview.value = !preview.value;
	title.value?.closest('._pageScrollable')?.scrollTo({ top: 0 });
}

function add(file: entities.DriveFile) {
	if (ids.value.includes(file.id)) return true;
	if (form.value.files.length >= articleFileLimit) {
		os.toast(t.fileLimit);
		return false;
	}
	form.value.files.push(file);
	return true;
}

function remove(fileId: string) {
	const oldIds = ids.value;
	form.value.files = form.value.files.filter(file => file.id !== fileId);
	form.value.body = remapArticleImages(form.value.body, buildIndexMap(oldIds, ids.value));
	if (form.value.coverId === fileId) form.value.coverId = null;
}

function setCover(file: entities.DriveFile | null) {
	if (file && !file.type.startsWith('image/')) {
		os.toast(t.imageRequired);
		return;
	}
	const previous = form.value.coverId;
	if (previous && !Array.from(articleImages(form.value.body).values()).includes(ids.value.indexOf(previous) + 1)) remove(previous);
	if (file && !add(file)) return;
	form.value.coverId = file?.id ?? null;
}

async function pickCover(event: MouseEvent) {
	const file = await selectFile({ anchorElement: event.currentTarget, multiple: false, label: t.addCover });
	if (file) setCover(file);
}

async function insertFiles(files: entities.DriveFile[]) {
	if (busy.value || !files.length) return;
	if (files.some(file => !/^(image|video)\//.test(file.type))) return os.toast(t.mediaRequired);
	const order = new Map(ids.value.map((id, index) => [id, index + 1]));
	const additions: entities.DriveFile[] = [];
	const tokens = files.map(file => {
		if (!order.has(file.id)) {
			additions.push(file);
			order.set(file.id, order.size + 1);
		}
		return inlineImageToken(order.get(file.id)!);
	});
	if (order.size > articleFileLimit) return os.toast(t.fileLimit);
	// One editing transaction preserves selection order and makes the batch undoable.
	if (additions.length) form.value.files.push(...additions);
	await nextTick();
	editor.value?.insert(tokens.join('\n'), true);
}

async function pickMedia(event: MouseEvent) {
	const files = await selectFile({ anchorElement: event.currentTarget, multiple: true, label: t.insertMedia });
	await insertFiles(files);
}

function upload(files: File[]) {
	if (busy.value || uploading.value) return;
	if (form.value.files.length + files.length > articleFileLimit) return os.toast(t.fileLimit);
	if (files.some(file => !/^(image|video)\//.test(file.type))) return os.toast(t.mediaRequired);
	uploading.value = true;
	const { dispose } = os.popup(defineAsyncComponent(() => import('@/components/MkUploaderDialog.vue')), {
		files: markRaw(files),
		multiple: true,
	}, {
		done: (uploaded: entities.DriveFile[]) => insertFiles(uploaded),
		closed: () => {
			uploading.value = false;
			dispose();
		},
	});
}

async function leave() {
	if (busy.value || uploading.value) return false;
	await save();
	return status.value !== t.saveFailed;
}

async function back() {
	if (await leave()) emit('back');
}

async function saveCopy() {
	if (busy.value || uploading.value || !conflicted.value) return;
	busy.value = true;
	try {
		const { createdDraft } = await os.apiWithDialog('notes/drafts/create', articlePayload({ ...form.value, sourceId: undefined, sourceRevision: undefined }), user.token);
		await finish();
		emit('saved', createdDraft);
		router.replace('/articles/:draftId', { params: { draftId: createdDraft.id } });
	} catch {
		// Keep the local copy available if the new draft could not be created.
		await markConflict();
	} finally {
		busy.value = false;
	}
}

async function discard() {
	if (!id.value || (await os.confirm({ type: 'warning', text: t.removeDraft })).canceled) return;
	busy.value = true;
	try {
		await save();
		if (conflicted.value) return;
		await os.apiWithDialog('notes/drafts/delete', { draftId: id.value, articleRevision: articleRevision.value }, user.token);
		await finish();
		emit('back');
	} catch (err) {
		if (isDraftConflict(err)) await markConflict();
	} finally {
		busy.value = false;
	}
}

function closeReview() {
	if (!busy.value) dialog.value?.close();
}

async function publish() {
	if (busy.value || uploading.value || !valid.value) return;
	busy.value = true;
	try {
		if (!await save()) {
			dialog.value?.close();
			return;
		}
		const { createdNote } = await misskeyApi('notes/create', {
			...articlePayload(publication.value),
			articleDraftId: id.value ?? undefined,
			articleRevision: articleRevision.value,
		}, user.token);
		await finish();
		dialog.value?.close();
		const editing = form.value.sourceId != null;
		globalEvents.emit('articleUpdated', createdNote.id);
		os.toast(editing ? t.updatedToast : t.publishedToast);
		router.replace('/articles/read/:articleId', { params: { articleId: createdNote.id } });
		if (!editing) {
			await nextTick();
			void shareArticle(createdNote, form.value.intro);
		}
	} catch (err) {
		sourceConflict.value = (err as { code?: string })?.code === 'ARTICLE_CONFLICT';
		if (isDraftConflict(err) || sourceConflict.value) {
			dialog.value?.close();
			await markConflict();
		} else {
			await os.alert({ type: 'error', title: t.saveFailed, text: (err as { message?: string })?.message ?? i18n.ts.error });
		}
	} finally {
		busy.value = false;
	}
}

defineExpose({ leave });
</script>

<style lang="scss" module>
.compose {
	--article-gutter: clamp(18px, 4cqw, 44px);
	container-type: inline-size;
	min-width: 0;
}

.top, .actions, .file, .cw, .save, .coverActions, .summary {
	display: flex;
	align-items: center;
}

.top {
	box-sizing: border-box;
	height: 53px;
	gap: 10px;
	padding: 0 16px 0 8px;
	position: sticky;
	top: var(--MI-stickyTop, 0px);
	z-index: 4;
	background: var(--MI_THEME-panel);
	border-bottom: 1px solid var(--MI_THEME-divider);
}

.tool {
	flex: none;
	width: 34px;
	height: 34px;
	font-size: 18px;
	border-radius: 50%;

	&:hover { background: var(--MI_THEME-panelHighlight); }
}

.preview {
	font-size: 0.92em;
	font-weight: bold;
	border-radius: 999px;
	border: 1px solid var(--MI_THEME-divider);
	padding: 7px 15px;
	white-space: nowrap;

	&:hover { color: var(--MI_THEME-accent); border-color: currentColor; }
}

.counter, .save {
	font-size: 0.79em;
	opacity: 0.74;
	white-space: nowrap;
}

.save {
	gap: 6px;
	min-width: 0;
	margin-inline-end: auto;

	i { font-size: 18px; }
	span { text-overflow: ellipsis; overflow: hidden; }
}

.warn, .notice { color: var(--MI_THEME-error); opacity: 1; }
.notice { padding: 10px var(--article-gutter); font-size: 0.85em; }

.lead, .read {
	padding: 24px var(--article-gutter) 0;
}

.cover {
	position: relative;
	aspect-ratio: 5 / 2;
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-bg);
	overflow: hidden;
}

.photo, .addCover {
	position: absolute !important;
	inset: 0;
	height: 100%;
	width: 100%;
}

.addCover {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 6px;
	color: var(--MI_THEME-fg);
	transition: background 0.15s;

	i { font-size: 1.75em; color: var(--MI_THEME-accent); }
	small { opacity: 0.65; }
	&:hover { background: var(--MI_THEME-accentedBg); }
}

.coverActions {
	position: absolute;
	gap: 8px;
	top: 12px;
	right: 12px;

	button {
		background: var(--MI_THEME-panel);
		color: var(--MI_THEME-fg);
		width: 36px;
		height: 36px;
		border-radius: 50%;
		border: 1px solid var(--MI_THEME-divider);
	}
}

.title {
	display: block;
	width: 100%;
	background: none;
	border: none;
	padding: 0;
	margin-top: 24px;
	color: var(--MI_THEME-fg);
	font: inherit;
	font-size: clamp(1.75em, 5.5cqw, 2.35em);
	font-weight: 800;
	line-height: 1.32;
	letter-spacing: -0.02em;
	resize: none;
	&::placeholder { color: var(--MI_THEME-fg); opacity: 0.48; }
	field-sizing: content;
	@supports (field-sizing: content) { overflow: hidden; }
	outline: none;
	overflow-wrap: anywhere;
}

.files, .bottom {
	margin: 16px var(--article-gutter);
	font-size: 0.9em;
}

.files > summary { cursor: pointer; }
.file {
	gap: 8px;
	border-bottom: 1px solid var(--MI_THEME-divider);
	> span:nth-child(2) { flex: 1; min-width: 0; }
}

.bottom { text-align: end; padding-block-end: 24px; color: var(--MI_THEME-error); }
.review { padding: 18px 22px; }
.summary {
	gap: 12px;
	justify-content: space-between;
	overflow-wrap: anywhere;
	small { flex: none; opacity: 0.65; }
}

.intro {
	display: grid;
	gap: 8px;
	> span { font-weight: bold; }
	textarea {
		padding: 10px 12px;
		background: transparent;
		color: inherit;
		font: inherit;
		border: 1px solid var(--MI_THEME-divider);
		border-radius: 10px;
		resize: vertical;
	}
}

.audience {
	border: 0;
	padding: 0;
	margin: 0;

	legend { font-weight: bold; margin-bottom: 10px; }

	label {
		display: flex;
		gap: 10px;
		align-items: center;
		padding: 11px 12px;
		cursor: pointer;
		border-radius: var(--MI-radius);
		margin-bottom: 4px;

		> i { font-size: 1.3em; }
		> span { flex: 1; }
		small { display: block; margin-top: 3px; opacity: 0.75; line-height: 1.45; }
		&:hover { background: var(--MI_THEME-panelHighlight); }
		&.picked { background: var(--MI_THEME-accentedBg); }
		input {
			appearance: none;
			width: 18px;
			height: 18px;
			margin: 0;
			border-radius: 50%;
			border: 2px solid var(--MI_THEME-inputBorder);
			background: var(--MI_THEME-panel);
			&:checked { border: 5px solid var(--MI_THEME-accent); }
			&:focus-visible { outline: 2px solid var(--MI_THEME-accent); outline-offset: 2px; }
		}
	}
}

.cw {
	border: 1px solid var(--MI_THEME-divider);
	border-radius: 8px;
	padding: 10px 12px;
	gap: 10px;

	input {
		border: 0;
		color: inherit;
		background: none;
		min-width: 0;
		flex: 1;
		font: inherit;
		outline: none;
	}

	&:focus-within { border-color: var(--MI_THEME-accent); }
}

.actions {
	justify-content: flex-end;
	gap: 10px;
	padding: 12px 20px;
}

@container (max-width: 535px) {
	.top { gap: 5px; padding-inline: 6px 10px; }
	.counter > span, .expand { display: none; }
	.preview { padding-inline: 12px; }
}

@container (max-width: 370px) {
	.save span { display: none; }
}

.files > summary {
	display: flex;
	align-items: center;
	gap: 6px;
	list-style: none;
	&::-webkit-details-marker { display: none; }
	i { color: var(--MI_THEME-accent); font-size: 0.9em; }
}

.files[open] > summary i { transform: rotate(90deg); }
</style>

<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="!focused" :class="$style.row">
	<MkAvatar :class="$style.avatar" :user="note.user" link preview/>
	<div :class="$style.identity">
		<MkA v-user-preview="note.user.id" :class="$style.name" :to="userPage(note.user)"><MkUserName :user="note.user"/></MkA>
		<div class="_ellipsis" :class="$style.muted"><MkAcct :user="note.user"/></div>
	</div>
	<MkFollowButton v-if="profile && canFollow" v-model:user="profile" full/>
	<slot name="menu"></slot>
</div>
<MkLoading v-if="loading"/>
<MkError v-else-if="failed" @retry="load()"/>
<ArticleBody
	v-else-if="article?.article?.body != null"
	:title="article.article.title"
	:intro="!focused ? article.article.intro : undefined"
	:body="article.article.body"
	:coverId="article.article.coverId"
	:files="article.files ?? []"
	:fileIds="article.fileIds ?? []"
	:user="article.user"
	:emojis="article.emojis"
>
	<template v-if="focused" #byline="{ time }">
		<div :class="$style.byline">
			<MkAvatar :class="$style.mini" :user="article.user" link preview/>
			<MkA :class="$style.name" :to="userPage(article.user)"><MkUserName :user="article.user"/></MkA>
			<MkFollowButton v-if="profile && canFollow" v-model:user="profile" full/>
		</div>
		<div :class="[$style.muted, $style.center]">
			<MkAcct :user="article.user"/> · {{ shortDate }} · {{ time }}
			<i v-if="article.visibility !== 'public'" :class="article.visibility === 'home' ? 'ti ti-home' : 'ti ti-lock'" :title="i18n.ts._visibility[article.visibility]"></i>
		</div>
		<slot name="actions"></slot>
	</template>
	<template #end>
		<aside :class="$style.author">
			<MkAvatar :class="$style.large" :user="article.user" link preview/>
			<MkA :class="$style.name" :to="userPage(article.user)"><MkUserName :user="article.user" :nowrap="false"/></MkA>
			<div v-if="profile?.description" :class="$style.bio">
				<Mfm :text="profile.description" :author="profile" :emojiUrls="profile.emojis"/>
			</div>
			<div :class="$style.links">
				<MkFollowButton v-if="profile && canFollow" v-model:user="profile" full large/>
				<MkA :class="$style.more" :to="userPage(article.user, 'articles')">{{ i18n.ts._article.moreByAuthor }}</MkA>
			</div>
			<MkA v-if="profile && isFollowersVisibleForMe(profile)" :class="$style.muted" :to="userPage(profile, 'followers')">{{ number(profile.followersCount) }} {{ i18n.ts.followers }}</MkA>
		</aside>
		<template v-if="!focused">
			<div :class="[$style.muted, $style.date]">
				<MkA :to="notePage(article)"><MkTime :time="article.createdAt" mode="absolute"/></MkA>
				<span> · {{ i18n.ts._visibility[article.visibility] }}</span>
			</div>
			<slot name="actions"></slot>
		</template>
	</template>
</ArticleBody>
<MkInfo v-else warn>{{ i18n.ts._article.missingArticle }}</MkInfo>
</template>

<script lang="ts" setup>
import { computed, shallowRef, ref, watch } from 'vue';
import type { entities } from 'misskey-js';
import { notePage } from '@@/js/note.js';
import { userPage } from '@@/js/user.js';
import { versatileLang } from '@@/js/intl-const.js';
import ArticleBody from '@/pages/articles/body.vue';
import MkFollowButton from '@/components/MkFollowButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import { misskeyApi } from '@/utility/misskey-api.js';
import { isFollowersVisibleForMe } from '@/utility/isFfVisibleForMe.js';
import number from '@/filters/number.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';

const props = defineProps<{ note: entities.Note; focused?: boolean }>();
const profile = shallowRef<entities.UserDetailed>();
const canFollow = computed(() => props.note.userId !== $i?.id && !profile.value?.isFollowing && !profile.value?.isBlocking && !profile.value?.isBlocked);
const shortDate = computed(() => {
	const date = new Date(props.note.createdAt);
	return new Intl.DateTimeFormat(versatileLang, {
		month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
	}).format(date);
});

watch(() => props.note.userId, userId => {
	profile.value = undefined;
	if (userId === $i?.id) {
		profile.value = $i;
	} else if (props.note.article?.body == null) {
		misskeyApi('users/show', { userId }).then(user => {
			if (props.note.userId === user.id) profile.value = user;
		}).catch(() => {});
	}
}, { immediate: true });

const article = shallowRef<entities.Note>();
const failed = ref(false);
const loading = ref(true);

async function load() {
	const noteId = props.note.id;
	loading.value = true;
	failed.value = false;
	try {
		const full = props.note.article?.body != null ? props.note : await misskeyApi('notes/show', { noteId, withArticleBody: true });
		if (props.note.id === noteId) article.value = full;
	} catch {
		if (props.note.id === noteId) failed.value = true;
	} finally {
		if (props.note.id === noteId) loading.value = false;
	}
}

watch(() => props.note.id, load, { immediate: true });
</script>

<style lang="scss" module>
.row, .byline, .links {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 15px;
}

.row { margin-bottom: 12px; }
.avatar, .mini, .large { flex: none; }
.avatar { width: 40px; height: 40px; }
.mini { width: 24px; height: 24px; }
.identity { flex: 1; min-width: 0; }
.name {
	display: block;
	font-weight: 700;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.35;
}
.muted { font-size: 14px; opacity: 0.72; line-height: 1.5; }
.center { text-align: center; }
.byline { justify-content: center; margin: 14px 0 3px; }
.author {
	display: flex;
	flex-direction: column;
	align-items: center;
	text-align: center;
	gap: 8px;
	padding: 36px 20px;
	margin: 72px auto 24px;
	background: color-mix(in srgb, var(--MI_THEME-fg) 6%, var(--MI_THEME-panel));
	border-radius: 16px;

	.name { font-size: 20px; max-width: 100%; }
}
.large { width: 56px; height: 56px; margin-bottom: 8px; }
.bio {
	font-size: 15px;
	max-width: 100%;
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 3;
	overflow: hidden;
}
.links { margin-top: 14px; justify-content: center; flex-wrap: wrap; }
.more {
	display: inline-flex;
	align-items: center;
	padding: 0 16px;
	height: 38px;
	border-radius: 99px;
	border: 1px solid var(--MI_THEME-divider);
	font-weight: 600;
	&:hover { background: var(--MI_THEME-panelHighlight); text-decoration: none; }
}
.date { margin-bottom: 8px; }
</style>

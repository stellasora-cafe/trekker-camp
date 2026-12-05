<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkWindow ref="uiWindow" :initialWidth="400" :initialHeight="500" :canResize="true" @closed="emit('closed')">
	<template #header>
		<i class="ti ti-exclamation-circle" style="margin-right: 0.5em;"></i>
		<I18n :src="i18n.ts.reportAbuseOf" tag="span">
			<template #name>
				<b><MkAcct :user="user"/></b>
			</template>
		</I18n>
	</template>
	<div class="_spacer" style="--MI_SPACER-min: 20px; --MI_SPACER-max: 28px;">
		<div class="_gaps_m" :class="$style.root">
			<MkInfo v-if="heartlinkMessage">{{ i18n.ts._heartlink.reportEncryptedCaption }}</MkInfo>
			<div class="">
				<MkTextarea v-model="comment">
					<template #label>{{ i18n.ts.details }}</template>
					<template #caption>{{ heartlinkMessage ? i18n.ts._heartlink.reportEncryptedTitle : i18n.ts.fillAbuseReportDescription }}</template>
				</MkTextarea>
			</div>
			<div class="">
				<MkButton primary full :wait="sending" :disabled="comment.length === 0 || sending" @click="send">{{ i18n.ts.send }}</MkButton>
			</div>
		</div>
	</div>
</MkWindow>
</template>

<script setup lang="ts">
import { ref, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import MkWindow from '@/components/MkWindow.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import MkButton from '@/components/MkButton.vue';
import MkInfo from '@/components/MkInfo.vue';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { heartlinkRuntime } from '@/utility/heartlink/runtime.js';

const $i = ensureSignin();

const props = defineProps<{
	user: Misskey.entities.UserLite;
	initialComment?: string;
	heartlinkMessage?: {
		convId: string;
		messageId: string;
	};
}>();

const emit = defineEmits<{
	(ev: 'closed'): void;
}>();

const uiWindow = useTemplateRef('uiWindow');
const comment = ref(props.initialComment ?? '');
const sending = ref(false);

async function send() {
	if (props.heartlinkMessage) {
		sending.value = true;
		try {
			await heartlinkRuntime.unlock($i.id);
			await heartlinkRuntime.submitEncryptedAbuseReport({
				targetUserId: props.user.id,
				convId: props.heartlinkMessage.convId,
				primaryMessageId: props.heartlinkMessage.messageId,
				statement: comment.value,
			});
			os.alert({
				type: 'success',
				text: i18n.ts.abuseReported,
			});
			uiWindow.value?.close();
			emit('closed');
		} catch (err) {
			os.alert({
				type: 'error',
				text: err instanceof Error ? err.message : i18n.ts.somethingHappened,
			});
		} finally {
			sending.value = false;
		}
		return;
	}

	os.apiWithDialog('users/report-abuse', {
		userId: props.user.id,
		comment: comment.value,
	}, undefined).then(() => {
		os.alert({
			type: 'success',
			text: i18n.ts.abuseReported,
		});
		uiWindow.value?.close();
		emit('closed');
	});
}
</script>

<style lang="scss" module>
.root {
	--root-margin: 16px;
}
</style>

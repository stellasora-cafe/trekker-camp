<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<span>
	<span>@{{ user.username }}</span>
	<span v-if="showAcctHost(user.host)" style="opacity: 0.5;">@{{ user.host }}</span>
</span>
</template>

<script lang="ts" setup>
import type * as Misskey from 'misskey-js';
import { showAcctHost } from '@@/js/user.js';

defineProps<{
	user: Misskey.entities.UserLite;
}>();
</script>

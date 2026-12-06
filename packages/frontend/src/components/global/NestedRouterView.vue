<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<Suspense :timeout="0">
	<component :is="currentPageComponent" :key="key" v-bind="Object.fromEntries(currentPageProps)"/>

	<template #fallback>
		<MkLoadingPage/>
	</template>
</Suspense>
</template>

<script lang="ts" setup>
import { inject, provide, ref, shallowRef } from 'vue';
import type { Router } from '@/router.js';
import type { PathResolvedResult } from '@/lib/nirax.js';
import MkLoadingPage from '@/pages/_loading_.vue';
import { DI } from '@/di.js';
import { resolveLoadedPageComponent } from '@/utility/route-preload.js';

const props = defineProps<{
	router?: Router;
}>();

const inheritedRouter = inject(DI.router);
const router = props.router ?? inheritedRouter;

if (router == null) {
	throw new Error('no router provided');
}
provide(DI.router, router);

const currentDepth = props.router != null && props.router !== inheritedRouter ? 0 : inject(DI.routerCurrentDepth, 0);
provide(DI.routerCurrentDepth, currentDepth + 1);

function resolveNested(current: PathResolvedResult, d = 0): PathResolvedResult | null {
	if (d === currentDepth) {
		return current;
	} else {
		if (current.child) {
			return resolveNested(current.child, d + 1);
		} else {
			return null;
		}
	}
}

const current = resolveNested(router.current)!;
const currentPageComponent = shallowRef('component' in current.route ? resolveLoadedPageComponent(current.route.component) : MkLoadingPage);
const currentPageProps = ref(current.props);
const key = ref(router.getCurrentFullPath());

router.useListener('change', ({ resolved }) => {
	const current = resolveNested(resolved);
	if (current == null || 'redirect' in current.route) return;
	currentPageComponent.value = resolveLoadedPageComponent(current.route.component);
	currentPageProps.value = current.props;
	key.value = router.getCurrentFullPath();
});
</script>

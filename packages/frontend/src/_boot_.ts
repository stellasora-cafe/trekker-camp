/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// https://vitejs.dev/config/build-options.html#build-modulepreload
import 'vite/modulepreload-polyfill';

// アイコンCSSは非同期で並行読み込みし、メインブートをブロックしない
void (import.meta.env.DEV
	? import('@tabler/icons-webfont/dist/tabler-icons.scss')
	: import('icons-subsetter/built/tabler-icons-frontend.css'));

import '@/style.scss';
import { mainBoot } from '@/boot/main-boot.js';
import { subBoot } from '@/boot/sub-boot.js';
import { usesMinimumShell } from '@/utility/page-back.js';

export function boot(stylesReady: Promise<unknown>) {
	if (usesMinimumShell(window.location.pathname)) {
		void subBoot(stylesReady);
	} else {
		void mainBoot(stylesReady);
	}
}

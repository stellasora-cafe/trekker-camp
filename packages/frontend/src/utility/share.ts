/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineAsyncComponent } from 'vue';
import { url } from '@@/js/config.js';
import { displayAcct, userName, userPage } from '@@/js/user.js';
import type * as Misskey from 'misskey-js';
import * as os from '@/os.js';

export type ShareTarget =
	| { kind: 'note'; noteId: string }
	| { kind: 'article'; articleId: string }
	| { kind: 'clip' | 'gallery'; id: string }
	| { kind: 'link'; title: string; url: string; text?: string }
	| { kind: 'profile'; title: string; url: string; author: string; avatar?: string; qrUrl: string };

export function profileShareTarget(user: Misskey.entities.User): ShareTarget {
	return {
		kind: 'profile',
		title: userName(user),
		author: '@' + displayAcct(user),
		avatar: user.avatarUrl ?? undefined,
		url: userPage(user, undefined, true),
		qrUrl: url + '/users/' + user.id,
	};
}

export function openShare(target: ShareTarget): void {
	const { dispose } = os.popup(defineAsyncComponent(() => import('@/components/MkShareDialog.vue')), { target }, {
		closed: () => dispose(),
	});
}

/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { url } from '@@/js/config.js';
import type { Note, UserDetailed } from 'misskey-js/entities.js';
import { misskeyApi } from '@/utility/misskey-api.js';

export type LocalQr = { type: 'user'; object: UserDetailed } | { type: 'note'; object: Note };

export async function resolveLocalQr(value: string): Promise<LocalQr | null> {
	try {
		const link = new URL(value);
		if (link.origin !== url || link.username || link.password || !['https:', 'http:'].includes(link.protocol)) return null;

		const account = /^\/@(\w{1,20})\/?$/.exec(link.pathname);
		if (account) {
			const user = await misskeyApi('users/show', { username: account[1] });
			return user.host == null ? { type: 'user', object: user } : null;
		}

		const route = /^\/(users|notes)\/([\w-]+)\/?$/.exec(link.pathname);
		if (!route) return null;
		if (route[1] === 'users') {
			const user = await misskeyApi('users/show', { userId: route[2] });
			return user.host == null ? { type: 'user', object: user } : null;
		}

		const note = await misskeyApi('notes/show', { noteId: route[2] });
		return note.isHidden ? null : { type: 'note', object: note };
	} catch {
		// Non-URLs, unavailable content and failed lookups stay in the raw results tab.
		return null;
	}
}

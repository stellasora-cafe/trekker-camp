/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { url } from '@@/js/config.js';
import { i18n } from '@/i18n.js';

export const gameProfilePrefix = url + '/game-profile/';

export function gameProfileShareTitle(): string {
	return i18n.ts._aboutCamp.name + ' · ' + i18n.ts._gameProfile.title;
}

export function linkedGameProfile(link: string) {
	if (!link.startsWith(gameProfilePrefix)) return null;
	const match = /^([a-zA-Z0-9]{1,32})\/([a-f0-9]{32})\/?(?:[?#].*)?$/.exec(link.slice(gameProfilePrefix.length));
	return match ? { userId: match[1], cardId: match[2], path: link.slice(url.length) } : null;
}

export type GameProfileLink = NonNullable<ReturnType<typeof linkedGameProfile>>;

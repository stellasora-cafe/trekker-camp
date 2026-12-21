/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { versatileLang } from '@@/js/intl-const.js';
import { i18n } from '@/i18n.js';

const timeFormat = new Intl.DateTimeFormat(versatileLang, { hour: 'numeric', minute: '2-digit', hourCycle: 'h23' });
const dateFormat = new Intl.DateTimeFormat(versatileLang, { year: 'numeric', month: 'long', day: 'numeric' });

export function lastEdited(editedAt: string): string {
	const date = new Date(editedAt);
	return i18n.tsx._noteEdit.lastEdited({ time: timeFormat.format(date).replace(/^0(?=\d:)/, ''), date: dateFormat.format(date) });
}

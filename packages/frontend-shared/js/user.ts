/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { host as localHost, url } from './config.js';

export const acct = (user: Misskey.Acct) => {
	return Misskey.acct.toString(user);
};

// Display only. Links and API parameters keep the original account identifier.
export function showAcctHost(host: string | null): boolean {
	return !!host && host.toLowerCase() !== localHost.toLowerCase();
}

export function displayAcct(user: Misskey.Acct): string {
	return showAcctHost(user.host) ? acct(user) : user.username;
}

export const userName = (user: Misskey.entities.User) => {
	return user.name || user.username;
};

export const userPage = (user: Misskey.Acct, path?: string, absolute = false) => {
	return `${absolute ? url : ''}/@${acct(user)}${(path ? `/${path}` : '')}`;
};

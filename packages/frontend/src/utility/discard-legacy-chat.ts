/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Drop only retired per-account databases for this origin. An older tab can
// block deletion, so never hold up startup or mark the cleanup as complete.
export async function discardLegacyChat(userId?: string): Promise<void> {
	if (typeof indexedDB === 'undefined') return;
	const prefix = 'heartlink-v1:' + encodeURIComponent(window.location.origin) + ':';
	const databases = indexedDB.databases ? await indexedDB.databases() :
		userId ? [{ name: prefix + encodeURIComponent(userId) }] : [];
	for (const { name } of databases) {
		if (name?.startsWith(prefix)) indexedDB.deleteDatabase(name);
	}
	for (const key of Object.keys(localStorage)) {
		if (key.startsWith('heartlink-pending-wipe:' + prefix)) localStorage.removeItem(key);
	}
}

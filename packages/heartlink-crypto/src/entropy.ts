/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Keep protocol entropy separate from the randomness consumed by primitive implementations.
export const systemEntropy = {
	fill: (target: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(target),
};

export function randomBytes(length: number) {
	return systemEntropy.fill(new Uint8Array(length));
}

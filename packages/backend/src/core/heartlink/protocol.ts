/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { compareBytes, decodeCbor, encodeCbor, fromBase64Url, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor, HybridPair } from '@trekker-camp/heartlink-crypto';
import type { EntityManager } from 'typeorm';
import { ApiError } from '@/server/api/error.js';
import { MiUser } from '@/models/User.js';

export const errors = {
	pinUnavailable: { message: 'PIN vault unavailable.', code: 'PIN_UNAVAILABLE', id: '5b1546e4-9468-42c2-89f4-b0ab7ef190f2', httpStatusCode: 503 },
	scope: { message: 'Scope denied.', code: 'SCOPE_DENIED', id: '347eb906-794d-4b42-ab98-d5a260839c27', httpStatusCode: 403 },
	material: { message: 'Evidence material unavailable.', code: 'MATERIAL_UNAVAILABLE', id: '8862fa9e-dd21-4e8a-b26a-31f897904174' },
	tampered: { message: 'Evidence verification failed.', code: 'TAMPERED_REJECTED', id: '70b3d8c0-efb8-4ba5-a4ca-02930de4622c' },
	limited: { message: 'Attempt limit reached.', code: 'RATE_LIMIT_EXCEEDED', id: '0a48f77d-e0a9-4f14-b8fd-7c6a86553ec2', httpStatusCode: 429 },
	expired: { message: 'Delegation expired.', code: 'DELEGATION_EXPIRED', id: 'dfc8fe1e-1f25-4740-953f-a92c3210f7ee', httpStatusCode: 403 },
	revoked: { message: 'Device revoked.', code: 'DEVICE_REVOKED', id: '32d565cb-e3b3-488b-8904-6b253c42a3d3', httpStatusCode: 403 },
	witness: { message: 'Witness freshness unavailable.', code: 'WITNESS_UNAVAILABLE', id: '29d32db9-49af-4609-8c57-7d43e27d4eaa', httpStatusCode: 503 },
	upgrade: { message: 'Encrypted chat is required.', code: 'UPGRADE_REQUIRED', id: '03ad8da6-ad1c-4e41-a029-8fc430464dea', httpStatusCode: 409 },
	invalid: { message: 'Invalid Heartlink request.', code: 'INVALID_HEARTLINK_REQUEST', id: '5d7894bf-071d-4685-813e-c738ef0804f7' },
	stale: { message: 'Conversation head changed.', code: 'STALE_EPOCH', id: '851da7e1-90d1-45b4-92c4-cb7bc0dff732', httpStatusCode: 409 },
	rekey: { message: 'Conversation needs a new epoch.', code: 'REKEY_REQUIRED', id: '34004a4c-e9dd-45d3-9be7-2a56ad564830', httpStatusCode: 409 },
	conflict: { message: 'Heartlink revision conflict.', code: 'HEARTLINK_CONFLICT', id: 'b746d22a-137a-4865-bbb0-74f13677d677', httpStatusCode: 409 },
	denied: { message: 'Heartlink access denied.', code: 'HEARTLINK_ACCESS_DENIED', id: 'a5906191-444a-4293-a8d0-52e1d61f02ed', httpStatusCode: 403 },
} as const;

export function check(condition: unknown, error: keyof typeof errors = 'invalid'): asserts condition {
	if (!condition) throw new ApiError(errors[error]);
}

export function encrypted(params: { encryptionVersion?: number; text?: unknown; fileId?: unknown; reaction?: unknown }) {
	check(params.encryptionVersion === 1 && params.text === undefined && params.fileId === undefined && params.reaction === undefined, 'upgrade');
}

export const zeroHash = new Uint8Array(48);
export const pack = (value: Cbor) => toBase64Url(encodeCbor(value));

export function unpack(input: string): Cbor {
	try {
		return decodeCbor(fromBase64Url(input), { maxDepth: 32, maxItems: 8192 });
	} catch {
		throw new ApiError(errors.invalid);
	}
}

export function tuple(input: Cbor, length: number) {
	check(Array.isArray(input) && input.length === length);
	return input as readonly Cbor[];
}

export function binary(input: Cbor, length?: number) {
	check(input instanceof Uint8Array && (length === undefined || input.length === length));
	return input;
}

export function pair(input: Cbor): HybridPair {
	const [a, b] = tuple(input, 2);
	return [binary(a), binary(b)];
}

export function integer(input: Cbor) {
	check(typeof input === 'number' && Number.isSafeInteger(input) && input >= 0);
	return input;
}

export function sortedUsers(users: string[]) {
	return users.sort((a, b) => compareBytes(encodeCbor(a), encodeCbor(b)));
}

export async function lockUsers(tx: EntityManager, users: string[]) {
	for (const id of sortedUsers([...new Set(users)])) {
		const user = await tx.findOne(MiUser, { where: { id }, select: { id: true, host: true }, lock: { mode: 'pessimistic_write' } });
		check(user && user.host === null, 'denied');
	}
}

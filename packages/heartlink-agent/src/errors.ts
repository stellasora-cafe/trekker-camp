/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const messages = {
	SCOPE_DENIED: 'Heartlink delegation scope denied.',
	DELEGATION_EXPIRED: 'Heartlink delegation expired.',
	DEVICE_REVOKED: 'Heartlink device revoked.',
	AUTHENTICATION_FAILED: 'Heartlink authentication failed.',
	ACCESS_DENIED: 'Heartlink API access denied.',
	HEARTLINK_ACCESS_DENIED: 'Heartlink conversation access denied.',
	HEARTLINK_CONFLICT: 'Heartlink conversation state conflicts with this request.',
	STALE_EPOCH: 'Heartlink conversation epoch changed.',
	REKEY_REQUIRED: 'Heartlink conversation needs a new epoch.',
	UPGRADE_REQUIRED: 'The conversation requires Heartlink encryption.',
	RATE_LIMIT_EXCEEDED: 'Heartlink request rate limit exceeded.',
	NO_SUCH_USER: 'Heartlink peer was not found.',
	NO_SUCH_ROOM: 'Heartlink room was not found.',
	INVALID_PARAM: 'Invalid Heartlink API parameter.',
	INVALID_HEARTLINK_REQUEST: 'Invalid Heartlink agent request.',
	KEY_UNAVAILABLE: 'Required Heartlink key material is unavailable.',
	TAMPERED_REJECTED: 'Heartlink verification failed.',
	TRANSPORT_ERROR: 'Heartlink API request failed.',
	KEYSTORE_ERROR: 'Heartlink key storage operation failed.',
} as const;

export type HeartlinkAgentErrorCode = keyof typeof messages;

export class HeartlinkAgentError extends Error {
	constructor(readonly code: HeartlinkAgentErrorCode) {
		super(messages[code]);
		this.name = 'HeartlinkAgentError';
	}
}

/** Transport messages, causes, and response bodies may contain credentials. */
export function transportError(error: unknown): HeartlinkAgentError {
	try {
		const value = error as { code?: unknown; error?: { code?: unknown } } | null;
		const code = value?.code ?? value?.error?.code;
		if (typeof code === 'string' && Object.hasOwn(messages, code)) return new HeartlinkAgentError(code as HeartlinkAgentErrorCode);
	} catch {
		// A transport may throw arbitrary objects, including objects with getters.
	}
	return new HeartlinkAgentError('TRANSPORT_ERROR');
}

export function assertAgent(condition: unknown, code: HeartlinkAgentErrorCode = 'INVALID_HEARTLINK_REQUEST'): asserts condition {
	if (!condition) throw new HeartlinkAgentError(code);
}

export async function verified<T>(operation: () => T | Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof HeartlinkAgentError) throw error;
		throw new HeartlinkAgentError('TAMPERED_REJECTED');
	}
}

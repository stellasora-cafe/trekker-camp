/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type ApiTransport = <T>(endpoint: string, data: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;

export async function accountApi<T>(userId: string, endpoint: string, data: Record<string, unknown>, signal?: AbortSignal) {
	if (endpoint.startsWith('heartlink/abuse-appeals/') && data.userId === userId && (endpoint.endsWith('/auth') || data.appealTicket)) {
		const response = await window.fetch('/api/' + endpoint, { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
			headers: { 'Content-Type': 'application/json', 'X-Camp-Client': 'web-v1' }, body: JSON.stringify(data), signal });
		const result = await response.json();
		if (!response.ok) throw result.error;
		return result as T;
	}
	const { misskeyApi } = await import('@/utility/misskey-api.js');
	const { $i } = await import('@/i.js');
	if (!$i || $i.id !== userId) throw new Error('ACCOUNT_LOCKED');
	signal?.throwIfAborted();
	return misskeyApi<T>(endpoint as Parameters<typeof misskeyApi>[0], data, $i.token, signal) as Promise<T>;
}

export const errorCodes = [
	'UPGRADE_REQUIRED', 'STALE_EPOCH', 'REKEY_REQUIRED', 'PIN_LOCKED', 'PIN_COOLDOWN', 'PIN_UNAVAILABLE', 'PIN_WRONG', 'IDENTITY_CHANGED',
	'ACCOUNT_LOCKED', 'HEARTLINK_CONFLICT', 'HEARTLINK_ACCESS_DENIED', 'INVALID_HEARTLINK_REQUEST', 'PREVIOUS_IDENTITY',
	'VERIFICATION_FAILED', 'ABORTED', 'WORKER_FAILED', 'QUEUE_FULL', 'VAULT_UNCONFIGURED',
	'PASSWORD_REQUIRED', 'INCORRECT_PASSWORD', 'STORAGE_UNAVAILABLE', 'NETWORK_ERROR', 'CAS_CONFLICT', 'DELEGATION_REVOKED',
	'WITNESS_UNAVAILABLE', 'RATE_LIMIT_EXCEEDED', 'DEVICE_REVOKED', 'RECOVERY_CODE_REQUIRED', 'PIN_REQUIRED', 'INVITE_REISSUE_REQUIRED',
	'INBOX_EXPIRED', 'PEER_INBOX_EXPIRED',
] as const;
export type HeartlinkErrorCode = typeof errorCodes[number];

export function errorCode(error: unknown, fallback: HeartlinkErrorCode): HeartlinkErrorCode {
	if (error && typeof error === 'object') {
		const { code, message, name } = error as { code?: unknown; message?: string; name?: string };
		if (name === 'AbortError') return 'ABORTED';
		if (name === 'TimeoutError' || message === 'Vault node unavailable' || message === 'Vault operation rejected') return 'PIN_UNAVAILABLE';
		if (name === 'TypeError' && typeof message === 'string' && /fetch|network/i.test(message)) return 'NETWORK_ERROR';
		if (typeof message === 'string' && message.startsWith('PIN_WRONG:')) return 'PIN_WRONG';
		return errorCodes.find(k => k === code || k === message) ?? fallback;
	}
	return fallback;
}

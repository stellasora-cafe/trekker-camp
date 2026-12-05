/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { reactive } from 'vue';
import { ensureSignin } from '@/i.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { heartChainStoreGet, heartChainStoreSet, heartChainStoreSetMany } from '@/heart-chain/store.js';

type Wasm = typeof import('@heart-chain/heart_chain_crypto.js');

type Mine = {
	deviceId: number;
	deviceClass: string;
	identityEd25519: string;
	oneTimePreKeyCount: number;
} | null;

type PublicDevice = {
	userId: string;
	deviceId: number;
	registrationId: number;
	identityEd25519: string;
	identityX25519: string;
	identityX25519Sig: string;
	signedPreKeyId: number;
	signedPreKey: string;
	signedPreKeySig: string;
	kyberPreKeyId: number;
	kyberPublic: string;
	kyberSig: string;
	oneTimePreKeyCount: number;
};

type Envelope = {
	copies: { type: string }[];
};

export type HeartChainTimelineMessage = {
	id: string;
	fromUserId: string;
	text?: string | null;
	e2ee?: unknown;
};

export const heartChainPlaintext = reactive<Record<string, string>>({});
export const heartChainFailure = reactive<Record<string, 'cannot-decrypt' | 'identity-changed' | 'no-local-plaintext'>>({});

let wasmPromise: Promise<Wasm> | null = null;
let queue: Promise<void> = Promise.resolve();
const timelines = new Map<string, HeartChainTimelineMessage[]>();
const acceptedIdentity = new Set<string>();

function wasm(): Promise<Wasm> {
	wasmPromise ??= (async () => {
		const [glue, wasmUrl] = await Promise.all([
			import('@heart-chain/heart_chain_crypto.js'),
			import('@heart-chain/heart_chain_crypto_bg.wasm?url'),
		]);
		await glue.default({ module_or_path: wasmUrl.default });
		return glue;
	})();
	return wasmPromise;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
	const run = () => {
		if (typeof navigator !== 'undefined' && navigator.locks != null) {
			return navigator.locks.request('heart-chain-e2ee', task);
		}
		return task();
	};
	const chained = queue.then(run, run);
	queue = chained.then(() => undefined, () => undefined);
	return chained;
}

function codeOf(error: unknown): string {
	if (typeof error === 'string') return error;
	if (error instanceof Error && error.message) return error.message;
	return 'unavailable';
}

function post<T>(endpoint: string, data: Record<string, unknown> = {}): Promise<T> {
	return misskeyApi(endpoint as 'chat/history', data as never) as Promise<T>;
}

function stateKey(userId: string): string {
	return `state:${userId}`;
}

async function ensureInner(userId: string): Promise<string> {
	const api = await wasm();
	let state = await heartChainStoreGet<string>(stateKey(userId));
	const mine = await post<Mine>('chat/e2ee/mine');
	if (state == null) {
		if (mine != null) {
			const { canceled } = await os.confirm({ type: 'warning', text: i18n.ts._chat.e2eeResetDevice });
			if (canceled) throw new Error('cancelled');
		}
		const generated = JSON.parse(api.heartChainGenerateDevice()) as { state: unknown; bundle: Record<string, unknown> };
		state = JSON.stringify(generated.state);
		await heartChainStoreSet(stateKey(userId), state);
		await post('chat/e2ee/register', { ...generated.bundle, deviceClass: 'companion', replace: mine != null });
		return state;
	}

	const identity = api.heartChainLocalIdentity(state);
	if (mine == null) {
		const bundle = JSON.parse(api.heartChainPublicBundle(state)) as Record<string, unknown>;
		await post('chat/e2ee/register', { ...bundle, deviceClass: 'companion', replace: false });
	} else if (mine.identityEd25519 !== identity) {
		const { canceled } = await os.confirm({ type: 'warning', text: i18n.ts._chat.e2eeResetDevice });
		if (canceled) throw new Error('cancelled');
		const bundle = JSON.parse(api.heartChainPublicBundle(state)) as Record<string, unknown>;
		await post('chat/e2ee/register', { ...bundle, deviceClass: 'companion', replace: true });
	} else if (mine.oneTimePreKeyCount < 8) {
		const replenished = JSON.parse(api.heartChainReplenish(state, 20)) as { state: unknown; oneTimePreKeys: unknown };
		state = JSON.stringify(replenished.state);
		await heartChainStoreSet(stateKey(userId), state);
		await post('chat/e2ee/prekeys', { oneTimePreKeys: replenished.oneTimePreKeys });
	}
	return state;
}

async function sendInner(recipientUserId: string, text: string, acceptIdentityChange: boolean): Promise<void> {
	const userId = ensureSignin().id;
	const api = await wasm();
	const state = await ensureInner(userId);
	const devices = await post<PublicDevice[]>('chat/e2ee/bundles', { userId: recipientUserId });
	if (devices.length === 0) throw new Error('peer-not-ready');

	const prepared = [];
	for (const device of devices) {
		const has = api.heartChainHasSession(state, recipientUserId, device.deviceId, device.identityEd25519);
		let oneTimePreKey: { id: number; publicKey: string } | null = null;
		if (!has) {
			const claimed = await post<{ deviceId: number; oneTimePreKey: { id: number; publicKey: string } | null }[]>('chat/e2ee/prekeys/claim', {
				userId: recipientUserId,
				deviceIds: [device.deviceId],
			});
			oneTimePreKey = claimed.find(item => item.deviceId === device.deviceId)?.oneTimePreKey ?? null;
			if (oneTimePreKey == null || typeof oneTimePreKey.publicKey !== 'string' || typeof oneTimePreKey.id !== 'number') {
				throw new Error('peer-not-ready');
			}
		}
		prepared.push({ ...device, oneTimePreKey });
	}

	let encrypted: { state: unknown; envelope: Envelope };
	try {
		encrypted = JSON.parse(api.heartChainEncrypt(state, userId, 1, JSON.stringify(prepared), text, acceptIdentityChange));
	} catch (err) {
		throw new Error(codeOf(err));
	}
	const initial = encrypted.envelope.copies.some(copy => copy.type === 'initial');
	const persisted = JSON.stringify(encrypted.state);
	// 后续消息先落会话再请求。请求失败会空跳一次链密钥，但不会在丢响应后重用同一把消息密钥。
	// 第一条握手失败则不落会话，避免对端从未建立时本地已经往前走。
	if (!initial) await heartChainStoreSet(stateKey(userId), persisted);
	const message = await post<{ id: string }>('chat/messages/create-to-user', {
		toUserId: recipientUserId,
		e2ee: encrypted.envelope,
	});
	await heartChainStoreSetMany([
		[stateKey(userId), persisted],
		[`plain:${message.id}`, text],
	]);
	heartChainPlaintext[message.id] = text;
	delete heartChainFailure[message.id];
}

async function syncInner(userId: string, messages: HeartChainTimelineMessage[]): Promise<void> {
	const api = await wasm();
	let state: string;
	try {
		state = await ensureInner(userId);
	} catch (err) {
		if (codeOf(err) === 'cancelled') return;
		throw err;
	}
	const pending = messages.filter(message => message.e2ee != null).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	for (const message of pending) {
		const cached = heartChainPlaintext[message.id] ?? await heartChainStoreGet<string>(`plain:${message.id}`);
		if (cached) {
			heartChainPlaintext[message.id] = cached;
			delete heartChainFailure[message.id];
			continue;
		}
		if (message.fromUserId === userId) {
			heartChainFailure[message.id] = 'no-local-plaintext';
			continue;
		}
		try {
			const decrypted = JSON.parse(api.heartChainDecrypt(state, userId, 1, JSON.stringify(message.e2ee), acceptedIdentity.has(message.id))) as { state: unknown; plaintext: string };
			state = JSON.stringify(decrypted.state);
			await heartChainStoreSetMany([
				[stateKey(userId), state],
				[`plain:${message.id}`, decrypted.plaintext],
			]);
			heartChainPlaintext[message.id] = decrypted.plaintext;
			delete heartChainFailure[message.id];
		} catch (err) {
			const code = codeOf(err);
			if (code === 'identity-changed') {
				heartChainFailure[message.id] = 'identity-changed';
				break;
			}
			heartChainFailure[message.id] = 'cannot-decrypt';
		}
	}
}

export function sendHeartChainMessage(recipientUserId: string, text: string, acceptIdentityChange = false): Promise<void> {
	return enqueue(() => sendInner(recipientUserId, text, acceptIdentityChange));
}

export function syncHeartChainTimeline(userId: string, peerUserId: string, messages: HeartChainTimelineMessage[]): Promise<void> {
	timelines.set(peerUserId, messages);
	return enqueue(() => syncInner(userId, messages));
}

export function acceptHeartChainIdentity(messageId: string, peerUserId: string): Promise<void> {
	acceptedIdentity.add(messageId);
	return enqueue(() => syncInner(ensureSignin().id, timelines.get(peerUserId) ?? []));
}

export async function heartChainSafetyNumber(remoteUserId: string): Promise<string> {
	return enqueue(async () => {
		const userId = ensureSignin().id;
		const api = await wasm();
		const state = await ensureInner(userId);
		const local = api.heartChainLocalIdentity(state);
		const devices = await post<PublicDevice[]>('chat/e2ee/bundles', { userId: remoteUserId });
		if (devices.length === 0) throw new Error('peer-not-ready');
		return api.heartChainSafetyNumber(JSON.stringify([local]), JSON.stringify(devices.map(device => device.identityEd25519)));
	});
}

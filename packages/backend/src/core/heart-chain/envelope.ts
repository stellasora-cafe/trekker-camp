/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as crypto from 'node:crypto';

/**
 * 心链信封的结构校验。服务器只确认版本、算法标识和地址，不解密。
 * 算法字符串必须和 packages/heart-chain-e2ee/crypto 写出的完全一致。
 */
export const HEART_CHAIN_ALG = {
	agreement: 'PQXDH',
	kem: 'X25519+ML-KEM-1024',
	kdf: 'HKDF-SHA256',
	kdfLabel: 'WhisperText_X25519_SHA-256_CRYSTALS-KYBER-1024',
	ratchet: 'vodozemac-double-ratchet',
	aead: 'Olm-AES-256-CBC-HMAC-SHA256',
	impl: 'vodozemac',
	implVersion: '0.12.0',
} as const;

const MAX_ENVELOPE_JSON = 65536;
const MAX_COPIES = 8;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export class HeartChainEnvelopeError extends Error {
	constructor(public readonly reason: string) {
		super(reason);
		this.name = 'HeartChainEnvelopeError';
	}
}

export type HeartChainEnvelope = {
	v: 1;
	alg: typeof HEART_CHAIN_ALG;
	sender: {
		userId: string;
		deviceId: number;
		identityEd25519: string;
	};
	copies: HeartChainCopy[];
};

type HeartChainCopy = {
	userId: string;
	deviceId: number;
	type: 'initial' | 'ratchet';
	olmType: 0 | 1;
	body: string;
	handshake?: HeartChainHandshake;
};

type HeartChainHandshake = {
	ephemeralKey: string;
	kemCiphertext: string;
	signedPreKeyId: number;
	oneTimePreKeyId: number;
	kyberPreKeyId: number;
	identityEd25519: string;
	identityX25519: string;
	identityX25519Sig: string;
};

export type HeartChainPublicBundle = {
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
	oneTimePreKeys: { id: number; publicKey: string; }[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeBase64(value: unknown, maxChars: number): Buffer | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > maxChars || !B64.test(value)) return null;
	const bytes = Buffer.from(value, 'base64');
	if (bytes.length === 0) return null;
	return bytes;
}

function requireBytes(value: unknown, length: number, maxChars: number): Buffer {
	const bytes = decodeBase64(value, maxChars);
	if (bytes == null || bytes.length !== length) throw new HeartChainEnvelopeError('invalid-encoding');
	return bytes;
}

function requireDeviceId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 127) {
		throw new HeartChainEnvelopeError('invalid-address');
	}
	return value;
}

function requireUserId(value: unknown): string {
	if (typeof value !== 'string' || value.length < 1 || value.length > 128) throw new HeartChainEnvelopeError('invalid-address');
	return value;
}

function requirePositiveInt(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
		throw new HeartChainEnvelopeError('invalid-prekey');
	}
	return value;
}

function sameAlg(value: unknown): value is typeof HEART_CHAIN_ALG {
	if (!isRecord(value)) return false;
	const keys = Object.keys(HEART_CHAIN_ALG);
	if (Object.keys(value).length !== keys.length) return false;
	return keys.every(key => value[key] === HEART_CHAIN_ALG[key as keyof typeof HEART_CHAIN_ALG]);
}

export function assertHeartChainEnvelope(value: unknown, fromUserId: string, toUserId: string): HeartChainEnvelope {
	let encoded = '';
	try {
		encoded = JSON.stringify(value);
	} catch {
		throw new HeartChainEnvelopeError('not-object');
	}
	if (encoded.length > MAX_ENVELOPE_JSON) throw new HeartChainEnvelopeError('too-large');
	if (!isRecord(value)) throw new HeartChainEnvelopeError('not-object');
	if (value.v !== 1) throw new HeartChainEnvelopeError('unsupported-version');
	if (!sameAlg(value.alg)) throw new HeartChainEnvelopeError('unsupported-version');
	if (!isRecord(value.sender)) throw new HeartChainEnvelopeError('invalid-address');
	const senderUserId = requireUserId(value.sender.userId);
	if (senderUserId !== fromUserId) throw new HeartChainEnvelopeError('invalid-address');
	const senderDeviceId = requireDeviceId(value.sender.deviceId);
	const senderIdentity = requireBytes(value.sender.identityEd25519, 32, 64);

	if (!Array.isArray(value.copies) || value.copies.length < 1 || value.copies.length > MAX_COPIES) {
		throw new HeartChainEnvelopeError('invalid-copies');
	}

	let addressedToRecipient = false;
	const copies: HeartChainCopy[] = value.copies.map(copy => {
		if (!isRecord(copy)) throw new HeartChainEnvelopeError('invalid-copies');
		const userId = requireUserId(copy.userId);
		if (userId !== fromUserId && userId !== toUserId) throw new HeartChainEnvelopeError('invalid-copies');
		if (userId === toUserId) addressedToRecipient = true;
		const deviceId = requireDeviceId(copy.deviceId);
		if (copy.type !== 'initial' && copy.type !== 'ratchet') throw new HeartChainEnvelopeError('invalid-copies');
		if (copy.olmType !== 0 && copy.olmType !== 1) throw new HeartChainEnvelopeError('invalid-copies');
		const bodyBytes = decodeBase64(copy.body, 16384);
		if (bodyBytes == null || bodyBytes.length < 16 || bodyBytes.length > 8192) throw new HeartChainEnvelopeError('invalid-encoding');

		let handshake: HeartChainHandshake | undefined;
		if (copy.type === 'initial') {
			if (!isRecord(copy.handshake)) throw new HeartChainEnvelopeError('invalid-handshake');
			const identityEd25519 = requireBytes(copy.handshake.identityEd25519, 32, 64);
			if (!identityEd25519.equals(senderIdentity)) throw new HeartChainEnvelopeError('bad-signature');
			requireBytes(copy.handshake.ephemeralKey, 32, 64);
			requireBytes(copy.handshake.kemCiphertext, 1568, 4096);
			requireBytes(copy.handshake.identityX25519, 32, 64);
			requireBytes(copy.handshake.identityX25519Sig, 64, 128);
			handshake = {
				ephemeralKey: copy.handshake.ephemeralKey as string,
				kemCiphertext: copy.handshake.kemCiphertext as string,
				signedPreKeyId: requirePositiveInt(copy.handshake.signedPreKeyId),
				oneTimePreKeyId: requirePositiveInt(copy.handshake.oneTimePreKeyId),
				kyberPreKeyId: requirePositiveInt(copy.handshake.kyberPreKeyId),
				identityEd25519: copy.handshake.identityEd25519 as string,
				identityX25519: copy.handshake.identityX25519 as string,
				identityX25519Sig: copy.handshake.identityX25519Sig as string,
			};
		} else if (copy.handshake != null) {
			throw new HeartChainEnvelopeError('invalid-handshake');
		}

		return {
			userId,
			deviceId,
			type: copy.type,
			olmType: copy.olmType,
			body: copy.body as string,
			...(handshake ? { handshake } : {}),
		};
	});

	if (!addressedToRecipient) throw new HeartChainEnvelopeError('invalid-copies');

	return {
		v: 1,
		alg: HEART_CHAIN_ALG,
		sender: {
			userId: senderUserId,
			deviceId: senderDeviceId,
			identityEd25519: value.sender.identityEd25519 as string,
		},
		copies,
	};
}

export function assertPublicBundle(value: unknown, options?: { requireOneTimePreKeys?: boolean; }): HeartChainPublicBundle {
	if (!isRecord(value)) throw new HeartChainEnvelopeError('invalid-bundle');
	const registrationId = value.registrationId;
	if (typeof registrationId !== 'number' || !Number.isInteger(registrationId) || registrationId < 1 || registrationId > 16383) {
		throw new HeartChainEnvelopeError('invalid-bundle');
	}
	requireBytes(value.identityEd25519, 32, 64);
	requireBytes(value.identityX25519, 32, 64);
	requireBytes(value.identityX25519Sig, 64, 128);
	requireBytes(value.signedPreKey, 32, 64);
	requireBytes(value.signedPreKeySig, 64, 128);
	requireBytes(value.kyberPublic, 1568, 4096);
	requireBytes(value.kyberSig, 64, 128);
	const oneTimePreKeys = assertOneTimePreKeys(value.oneTimePreKeys ?? [], options?.requireOneTimePreKeys ? 1 : 0, 100);
	return {
		registrationId,
		identityEd25519: value.identityEd25519 as string,
		identityX25519: value.identityX25519 as string,
		identityX25519Sig: value.identityX25519Sig as string,
		signedPreKeyId: requirePositiveInt(value.signedPreKeyId),
		signedPreKey: value.signedPreKey as string,
		signedPreKeySig: value.signedPreKeySig as string,
		kyberPreKeyId: requirePositiveInt(value.kyberPreKeyId),
		kyberPublic: value.kyberPublic as string,
		kyberSig: value.kyberSig as string,
		oneTimePreKeys,
	};
}

export function assertOneTimePreKeys(value: unknown, minimum: number, maximum: number): { id: number; publicKey: string; }[] {
	if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw new HeartChainEnvelopeError('invalid-prekey');
	const seen = new Set<number>();
	return value.map(item => {
		if (!isRecord(item)) throw new HeartChainEnvelopeError('invalid-prekey');
		const id = requirePositiveInt(item.id);
		if (seen.has(id)) throw new HeartChainEnvelopeError('invalid-prekey');
		seen.add(id);
		requireBytes(item.publicKey, 32, 64);
		return { id, publicKey: item.publicKey as string };
	});
}

function verifyEd25519(publicKey: Buffer, message: Buffer, signature: Buffer): boolean {
	const key = crypto.createPublicKey({
		key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
		format: 'der',
		type: 'spki',
	});
	return crypto.verify(null, message, key, signature);
}

/** 只检查这包公钥是自洽的。服务器没有身份目录之外的信任根。 */
export function verifyBundleSignatures(bundle: HeartChainPublicBundle): boolean {
	try {
		const identity = requireBytes(bundle.identityEd25519, 32, 64);
		const x25519 = requireBytes(bundle.identityX25519, 32, 64);
		const x25519Sig = requireBytes(bundle.identityX25519Sig, 64, 128);
		const signedPreKey = requireBytes(bundle.signedPreKey, 32, 64);
		const signedPreKeySig = requireBytes(bundle.signedPreKeySig, 64, 128);
		const kyber = requireBytes(bundle.kyberPublic, 1568, 4096);
		const kyberSig = requireBytes(bundle.kyberSig, 64, 128);
		return verifyEd25519(identity, x25519, x25519Sig)
			&& verifyEd25519(identity, signedPreKey, signedPreKeySig)
			&& verifyEd25519(identity, kyber, kyberSig);
	} catch {
		return false;
	}
}

/** 推送服务只知道「有一条新心链」，拿不到正文，也拿不到密文。 */
export function redactHeartChainPush<T extends { text?: string | null; e2ee?: unknown; file?: unknown; fileId?: string | null; }>(body: T): T {
	if (body.e2ee == null) return body;
	return {
		...body,
		text: null,
		file: null,
		fileId: null,
		e2ee: { v: 1 },
	};
}

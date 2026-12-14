/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { bytes, constantTimeEqual, requireValid, uint } from './cbor.js';
import { domainEncode, hkdfSha256, hmacSha256, randomBytes, sha384 } from './domain.js';
import { isHeartlinkWasmReady, wasmCall } from './wasm.js';
import type { Cbor, Uint } from './cbor.js';

export * from './vault-channel.js';

const Point = ristretto255.Point;
const field = Point.Fn;
const pinDomain = 'trekker-heartlink-v1-PIN-ristretto255_XMD:SHA-512_R255MAP_RO_';
type Element = InstanceType<typeof Point>;
export type NodeId = 'vps' | 'cf' | 'vercel';

function littleEndian(data: Uint8Array) {
	let value = 0n;
	for (let i = data.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[i]);
	return value;
}

function scalar(data: Uint8Array, allowZero = false) {
	bytes(data, 32);
	const value = littleEndian(data);
	requireValid(value < field.ORDER && (value !== 0n || allowZero));
	return value;
}

function randomScalar() {
	for (;;) {
		const data = randomBytes(32);
		data[31] &= 31;
		const value = littleEndian(data);
		data.fill(0);
		if (value > 0n && value < field.ORDER) return value;
	}
}

function point(data: Uint8Array) {
	bytes(data, 32);
	const result = Point.fromBytes(data);
	requireValid(!result.is0());
	return result;
}

export function hashToRistretto(pinBytes: Uint8Array, domain: string | Uint8Array = pinDomain) {
	return ristretto255_hasher.hashToCurve(pinBytes, { DST: domain }).toBytes();
}

const pinArgon = { name: 'Argon2id', memory: 65536, passes: 3, parallelism: 1 };
let nativePinSupported: boolean | undefined;

function canUseNativePin(): boolean {
	if (nativePinSupported === undefined) {
		const probe = { ...pinArgon, nonce: new Uint8Array(16) };
		const subtle = globalThis.SubtleCrypto as (typeof SubtleCrypto & {
			supports?: (operation: string, algorithm: typeof probe, length: number) => boolean;
		}) | undefined;
		nativePinSupported = subtle?.supports?.('deriveBits', probe, 512) === true;
	}
	return nativePinSupported;
}

// A cold or blocked worker chunk must never hold up unlocking an existing account.
type Sodium = typeof import('libsodium-wrappers-sumo').default;
let workerSodium: Sodium | undefined;
let workerSodiumLoading: Promise<void> | undefined;

export function warmPinWorker(): void {
	if (workerSodiumLoading || isHeartlinkWasmReady() || typeof DedicatedWorkerGlobalScope === 'undefined' || !(globalThis instanceof DedicatedWorkerGlobalScope) || canUseNativePin()) return;
	workerSodiumLoading = import('libsodium-wrappers-sumo').then(async ({ default: api }) => {
		await api.ready;
		workerSodium = api;
	}).catch(() => {
		workerSodiumLoading = undefined;
	});
}

function pinInput(pin: string) {
	requireValid(typeof pin === 'string' && /^[0-9]{6}$/.test(pin) && pin.length === 6);
	warmPinWorker();
	return point(hashToRistretto(new TextEncoder().encode(pin)));
}

export function splitOprfSecret() {
	for (;;) {
		const secret = randomScalar();
		const slope = randomScalar();
		const scalars = [1, 2, 3].map(i => field.add(secret, field.mul(slope, BigInt(i))));
		if (scalars.includes(0n)) continue;
		return {
			secret: field.toBytes(secret),
			shares: scalars.map((k, i) => ({ index: i + 1, secretShare: field.toBytes(k), commitment: Point.BASE.multiply(k).toBytes() })),
		};
	}
}

export function registrationPinOutput(pin: string, secret: Uint8Array) {
	return pinInput(pin).multiply(scalar(secret)).toBytes();
}

export function blindPin(pin: string) {
	const r = randomScalar();
	return { blindFactor: field.toBytes(r), blindedElement: pinInput(pin).multiply(r).toBytes() };
}

export type DleqProof = readonly [Uint8Array, Uint8Array];

function challenge(origin: string, context: Cbor, points: Element[]) {
	const encoded = domainEncode(origin, 'toprf-dleq', [context, points.map(p => p.toBytes())]);
	return field.create(littleEndian(sha512(encoded)));
}

export function evaluateShare(origin: string, secretShare: Uint8Array, commitment: Uint8Array, blindedElement: Uint8Array, context: Cbor) {
	const k = scalar(secretShare);
	const pk = point(commitment);
	requireValid(Point.BASE.multiply(k).equals(pk));
	const b = point(blindedElement);
	const z = b.multiply(k);
	const nonce = randomScalar();
	const c = challenge(origin, context, [Point.BASE, pk, b, z, Point.BASE.multiply(nonce), b.multiply(nonce)]);
	const proof: DleqProof = [field.toBytes(c), field.toBytes(field.sub(nonce, field.mul(c, k)))];
	return { evaluatedElement: z.toBytes(), dleqProof: proof };
}

export function verifyDleqProof(origin: string, commitment: Uint8Array, blindedElement: Uint8Array, evaluatedElement: Uint8Array, proof: DleqProof, context: Cbor) {
	try {
		requireValid(proof.length === 2);
		const pk = point(commitment);
		const b = point(blindedElement);
		const z = point(evaluatedElement);
		const c = scalar(proof[0], true);
		const s = scalar(proof[1], true);
		const a = Point.BASE.multiplyUnsafe(s).add(pk.multiplyUnsafe(c));
		const t = b.multiplyUnsafe(s).add(z.multiplyUnsafe(c));
		return c === challenge(origin, context, [Point.BASE, pk, b, z, a, t]);
	} catch {
		return false;
	}
}

// Supply index, commitment and context from the authenticated registration and pending request.
export interface ShareResponse {
	index: number;
	commitment: Uint8Array;
	context: Cbor;
	evaluatedElement: Uint8Array;
	dleqProof: DleqProof;
}

export function combineAndUnblind(origin: string, blindFactor: Uint8Array, shares: readonly ShareResponse[], blindedElement: Uint8Array) {
	requireValid(shares.length === 2 && shares[0].index !== shares[1].index);
	for (const share of shares) {
		requireValid([1, 2, 3].includes(share.index) && verifyDleqProof(origin, share.commitment, blindedElement, share.evaluatedElement, share.dleqProof, share.context));
	}
	const [i, j] = shares.map(share => BigInt(share.index));
	const a = field.div(j, field.sub(j, i));
	const b = field.div(i, field.sub(i, j));
	const z = point(shares[0].evaluatedElement).multiply(a).add(point(shares[1].evaluatedElement).multiply(b));
	requireValid(!z.is0());
	return z.multiply(field.inv(scalar(blindFactor))).toBytes();
}

async function stretchPinOutput(y: Uint8Array, origin: string, userId: string, regGen: Uint) {
	point(y);
	uint(regGen);
	const salt = hkdfSha256(y, origin, 'pin-salt', [userId, regGen], 16);
	try {
		if (canUseNativePin()) {
			const params = { ...pinArgon, nonce: salt };
			const input = new Uint8Array(y);
			try {
				const native = crypto.subtle as SubtleCrypto & {
					importKey(format: 'raw-secret', data: Uint8Array<ArrayBuffer>, algorithm: string, extractable: false, usages: KeyUsage[]): Promise<CryptoKey>;
				};
				const key = await native.importKey('raw-secret', input, params.name, false, ['deriveBits']);
				return new Uint8Array(await crypto.subtle.deriveBits(params, key, 512));
			} catch (error) {
				if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error;
				nativePinSupported = false;
			} finally {
				input.fill(0);
			}
		}

		const accelerated = wasmCall('argon2id_pin', [y, salt], [64], y.length, salt.length);
		if (accelerated) return accelerated[0];
		if (workerSodium) return workerSodium.crypto_pwhash(64, y, salt, 3, 65536 * 1024, workerSodium.crypto_pwhash_ALG_ARGON2ID13);
		warmPinWorker();
		return await argon2idAsync(y, salt, { version: 0x13, m: 65536, t: 3, p: 1, dkLen: 64 });
	} finally {
		salt.fill(0);
	}
}

export async function derivePinWrappingKey(y: Uint8Array, origin: string, userId: string, slotId: string, regGen: Uint, providerId: string) {
	const secret = await stretchPinOutput(y, origin, userId, regGen);
	try {
		return hkdfSha256(secret, origin, 'pin-slot', [userId, slotId, regGen, providerId]);
	} finally {
		secret.fill(0);
	}
}

export async function deriveVaultResetAuthKey(y: Uint8Array, origin: string, userId: string, regGen: Uint, nodeId: NodeId) {
	const secret = await stretchPinOutput(y, origin, userId, regGen);
	try {
		return hkdfSha256(secret, origin, 'vault-reset', [userId, regGen, nodeId]);
	} finally {
		secret.fill(0);
	}
}

export async function deriveVaultPinKeys(y: Uint8Array, origin: string, userId: string, slotId: string, regGen: Uint, providerId: string, nodeIds: readonly NodeId[]) {
	const secret = await stretchPinOutput(y, origin, userId, regGen);
	try {
		return {
			wrappingKey: hkdfSha256(secret, origin, 'pin-slot', [userId, slotId, regGen, providerId]),
			resetAuthKeys: nodeIds.map(nodeId => hkdfSha256(secret, origin, 'vault-reset', [userId, regGen, nodeId])),
		};
	} finally {
		secret.fill(0);
	}
}

export type ConfirmChallenge = readonly [string, Uint, NodeId, Cbor, Uint8Array];
export function computeVaultConfirmMac(resetAuthKey: Uint8Array, origin: string, challengeFields: ConfirmChallenge) {
	bytes(resetAuthKey, 32);
	return hmacSha256(resetAuthKey, domainEncode(origin, 'vault-confirm', challengeFields));
}

// Transport [resetAuthKey, mac] only inside the matching node's authenticated channel.
export function verifyVaultConfirmMac(registeredDigest: Uint8Array, resetAuthKey: Uint8Array, origin: string, challengeFields: ConfirmChallenge, mac: Uint8Array) {
	return resetAuthKey.length === 32 && constantTimeEqual(sha384(resetAuthKey), registeredDigest) && constantTimeEqual(computeVaultConfirmMac(resetAuthKey, origin, challengeFields), mac);
}

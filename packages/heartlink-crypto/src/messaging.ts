/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { open, seal } from './aead.js';
import { decryptAttachment, validateCapability, validateManifest } from './attachments.js';
import { bytes, compareBytes, constantTimeEqual, decodeCbor, encodeCbor, requireValid, sameCbor, toBase64Url, uint } from './cbor.js';
import { domainEncode, hashStructure, hkdfSha256, hmacSha256, hmacSha384, sha384 } from './domain.js';
import { T } from './merkle.js';
import { hybridSign, hybridVerify } from './pqc.js';
import type { Sealed } from './aead.js';
import type { AttachmentDescriptor, FileCapability, Manifest } from './attachments.js';
import type { Cbor, Uint } from './cbor.js';
import type { HybridPair } from './pqc.js';

export type DirectoryRev = readonly (readonly [string, Uint])[];
export type EpochHeader = readonly [Uint8Array, Uint, Uint8Array, Uint, string, DirectoryRev, Uint8Array, Uint8Array, Uint8Array, string, Uint];
export type EpochCommit = readonly [EpochHeader, Uint8Array, Uint8Array, HybridPair];
export type MessageKind = 'message' | 'react' | 'unreact' | 'delete';
export type MessageHeader = readonly [1, 1, Uint8Array, Uint, Uint8Array, MessageKind, string | null, string, string, string | null, Uint8Array, Uint, Uint8Array | null, string | null];
export type MessageBody = readonly [readonly [string | null, readonly [Uint, Uint8Array] | null], readonly AttachmentDescriptor[], string | null];
export type BlobRefs = readonly (readonly [Uint8Array, Uint8Array])[];
export type FrankingTag = readonly [Uint8Array, Uint8Array];
export type MessageWire = readonly [MessageHeader, Sealed, Sealed, FrankingTag, BlobRefs, HybridPair];
export type StampBody = readonly [string, Uint8Array, string, Uint, string, string | null, string, string | null, Uint, Uint8Array, FrankingTag, Uint8Array, Uint8Array, DirectoryRev, Uint8Array, Uint8Array, string];
export type DeliveryStamp = readonly [StampBody, HybridPair];

export function computeDmConvId(origin: string, a: string, b: string) {
	requireValid(a !== b);
	return sha384(domainEncode(origin, 'dm', [a, b].sort((x, y) => compareBytes(encodeCbor(x), encodeCbor(y)))));
}

export function computeRoomConvId(origin: string, roomId: string) {
	return sha384(domainEncode(origin, 'room', [roomId]));
}

function validateEpochParent(epoch: Uint, parent: Uint8Array) {
	uint(epoch);
	bytes(parent, 48);
	requireValid(epoch > 0 && parent.every(byte => byte === 0) === (BigInt(epoch) === 1n));
}

export function computeEpochCommit(ek: Uint8Array, origin: string, convId: Uint8Array, epoch: Uint, parent: Uint8Array, roster: Uint8Array, access: Uint8Array) {
	bytes(ek, 32);
	validateEpochParent(epoch, parent);
	return hkdfSha256(ek, origin, 'epoch-commit', [convId, epoch, parent, roster, access]);
}

function validateEpoch(header: EpochHeader) {
	requireValid(header.length === 11 && (header[10] === 1 || header[10] === 1n));
	bytes(header[0], 48);
	validateEpochParent(header[1], header[2]);
	uint(header[3]);
	requireValid(typeof header[4] === 'string' && typeof header[9] === 'string');
	validateDirectoryRev(header[5]);
	bytes(header[6], 48);
	bytes(header[7], 48);
	bytes(header[8], 32);
}

export function buildEpochCommit(origin: string, header: EpochHeader, operationProofHash: Uint8Array, recipients: readonly (readonly Cbor[])[], secret: HybridPair): EpochCommit {
	validateEpoch(header);
	bytes(operationProofHash, 48);
	const manifest = T(origin, 'envelopes', recipients);
	return [header, operationProofHash, manifest, hybridSign(origin, 'epoch', [header, operationProofHash, manifest], secret)];
}

export function verifyEpochCommit(origin: string, commit: EpochCommit, publicKey: HybridPair, ek: Uint8Array, recipients: readonly (readonly Cbor[])[]) {
	try {
		const [header, operation, manifest, sig] = commit;
		validateEpoch(header);
		bytes(operation, 48);
		return commit.length === 4 && constantTimeEqual(computeEpochCommit(ek, origin, header[0], header[1], header[2], header[6], header[7]), header[8]) &&
			constantTimeEqual(T(origin, 'envelopes', recipients), manifest) && hybridVerify(origin, 'epoch', [header, operation, manifest], sig, publicKey);
	} catch {
		return false;
	}
}

function chainContext(convId: Uint8Array, epoch: Uint, deviceId: string, n: Uint) {
	uint(n, 0x7fffffffffffffffn);
	return [convId, epoch, deviceId, BigInt(n) / 128n];
}

export function deriveChainKey(ek: Uint8Array, origin: string, convId: Uint8Array, epoch: Uint, deviceId: string, n: Uint): Uint8Array {
	bytes(ek, 32);
	const ctx = chainContext(convId, epoch, deviceId, n);
	let ck = hkdfSha256(ek, origin, 'chain', ctx);
	const advance = domainEncode(origin, 'advance', ctx);
	for (let i = 0; i < Number(BigInt(n) % 128n); i++) {
		const next = hmacSha256(ck, advance);
		ck.fill(0);
		ck = next;
	}
	return ck;
}

export function deriveMessageKey(ek: Uint8Array, origin: string, hdr: MessageHeader) {
	validateHeader(hdr);
	const ctx = chainContext(hdr[2], hdr[3], hdr[8], hdr[11]);
	const ck = deriveChainKey(ek, origin, hdr[2], hdr[3], hdr[8], hdr[11]);
	try {
		return hkdfSha256(ck, origin, 'message', [ctx, hdr[11], hdr[10]]);
	} finally {
		ck.fill(0);
	}
}

export function deriveMessageSubkeys(mk: Uint8Array, origin: string, hdr: MessageHeader) {
	bytes(mk, 32);
	return { KB: hkdfSha256(mk, origin, 'body-key', hdr), KF: hkdfSha256(mk, origin, 'franking-key', hdr), KC: hkdfSha256(mk, origin, 'file-caps', hdr) };
}

function validateHeader(h: MessageHeader) {
	requireValid(Array.isArray(h) && h.length === 14 && h[0] === 1 && h[1] === 1 && ['message', 'react', 'unreact', 'delete'].includes(h[5]));
	bytes(h[2], 48);
	uint(h[3]);
	requireValid(h[3] > 0 && typeof h[7] === 'string' && typeof h[8] === 'string' && (h[9] === null || typeof h[9] === 'string'));
	bytes(h[4], 48);
	bytes(h[10], 16);
	uint(h[11], 0x7fffffffffffffffn);
	if (h[12] !== null) bytes(h[12], 48);
	requireValid(h[5] === 'message' ? h[6] === null : typeof h[6] === 'string');
	requireValid(h[5] === 'unreact' ? typeof h[13] === 'string' : h[13] === null);
}

function references(body: MessageBody): BlobRefs {
	requireValid(Array.isArray(body) && body.length === 3 && Array.isArray(body[0]) && body[0].length === 2 && Array.isArray(body[1]));
	const [text, checkpoint] = body[0];
	requireValid(text === null || (typeof text === 'string' && Array.from(text).length <= 2000));
	requireValid(body[2] === null || typeof body[2] === 'string');
	if (checkpoint !== null) {
		requireValid(Array.isArray(checkpoint) && checkpoint.length === 2);
		uint(checkpoint[0]);
		bytes(checkpoint[1], 48);
	}
	const ids = new Set<string>();
	const refs = body[1].map((descriptor): [Uint8Array, Uint8Array] => {
		requireValid(Array.isArray(descriptor) && descriptor.length === 3);
		validateManifest(descriptor[0]);
		bytes(descriptor[1], 48);
		const id = toBase64Url(descriptor[0][0]);
		requireValid(!ids.has(id));
		ids.add(id);
		return [descriptor[0][0], hashStructure(descriptor[0])];
	});
	return refs.sort((a, b) => compareBytes(encodeCbor(a), encodeCbor(b)));
}

function validateCaps(refs: BlobRefs, caps: readonly FileCapability[]) {
	requireValid(Array.isArray(caps) && caps.length === refs.length);
	const ids = new Set(refs.map(ref => toBase64Url(ref[0])));
	for (const cap of caps) {
		validateCapability(cap);
		requireValid(ids.delete(toBase64Url(cap[0])));
	}
}

function frank(origin: string, kf: Uint8Array, hdr: MessageHeader, body: MessageBody, c: Sealed, caps: Sealed): FrankingTag {
	bytes(kf, 32);
	const kfc = sha384(domainEncode(origin, 'franking-key-commit', [hdr, kf]));
	return [kfc, hmacSha384(kf, domainEncode(origin, 'frank', [hdr, kfc, hashStructure(body), hashStructure(c), hashStructure(caps)]))];
}

function signedFields(hdr: MessageHeader, c: Sealed, caps: Sealed, ft: FrankingTag, refs: BlobRefs) {
	return [hdr, hashStructure(c), hashStructure(caps), ft, refs];
}

export async function encryptMessageWire(origin: string, ek: Uint8Array, hdr: MessageHeader, body: MessageBody, fileCapabilities: readonly FileCapability[], deviceSecret: HybridPair): Promise<MessageWire> {
	const refs = references(body);
	validateCaps(refs, fileCapabilities);
	const mk = deriveMessageKey(ek, origin, hdr);
	const { KB, KF, KC } = deriveMessageSubkeys(mk, origin, hdr);
	mk.fill(0);
	try {
		const c = await seal(KB, origin, ['body', hdr], encodeCbor(body));
		const caps = await seal(KC, origin, ['caps', hdr], encodeCbor(fileCapabilities));
		const ft = frank(origin, KF, hdr, body, c, caps);
		return [hdr, c, caps, ft, refs, hybridSign(origin, 'message', signedFields(hdr, c, caps, ft, refs), deviceSecret)];
	} finally {
		KB.fill(0);
		KF.fill(0);
		KC.fill(0);
	}
}

async function verifyBody(origin: string, wire: MessageWire, pk: HybridPair, kb: Uint8Array, kf: Uint8Array) {
	const [hdr, c, caps, ft, refs, sig] = wire;
	validateHeader(hdr);
	requireValid(wire.length === 6 && hybridVerify(origin, 'message', signedFields(hdr, c, caps, ft, refs), sig, pk), 'Invalid device signature');
	const body = decodeCbor(await open(kb, origin, ['body', hdr], c)) as MessageBody;
	requireValid(sameCbor(references(body), refs) && sameCbor(frank(origin, kf, hdr, body, c, caps), ft));
	return body;
}

export async function decryptAndVerifyMessageWire(origin: string, ek: Uint8Array, wire: MessageWire, deviceKey: HybridPair) {
	const mk = deriveMessageKey(ek, origin, wire[0]);
	const { KB, KF, KC } = deriveMessageSubkeys(mk, origin, wire[0]);
	mk.fill(0);
	try {
		const body = await verifyBody(origin, wire, deviceKey, KB, KF);
		const capabilities = decodeCbor(await open(KC, origin, ['caps', wire[0]], wire[2])) as readonly FileCapability[];
		validateCaps(wire[4], capabilities);
		return { body, capabilities };
	} finally {
		KB.fill(0);
		KF.fill(0);
		KC.fill(0);
	}
}

export function computeCiphertextHash(origin: string, wire: MessageWire) {
	return sha384(domainEncode(origin, 'message-ciphertext', [wire[1], wire[2], wire[4]]));
}

export function computeWireHash(wire: MessageWire) {
	return hashStructure(wire);
}

export function computeReceiptHash(stamp: DeliveryStamp) {
	return hashStructure(stamp);
}

export function computeAuthStateHash(origin: string, userId: string, identityGen: Uint, ik: HybridPair, deviceId: string, signedCert: Cbor, epochHash: Uint8Array, accessHash: Uint8Array, directoryRev: DirectoryRev, securityRev: Uint) {
	return sha384(domainEncode(origin, 'accept-auth', [userId, identityGen, hashStructure(ik), deviceId, hashStructure(signedCert), epochHash, accessHash, directoryRev, securityRev]));
}

function matchesWire(origin: string, body: StampBody, wire: MessageWire) {
	validateHeader(wire[0]);
	requireValid(wire.length === 6 && body.length === 17 && typeof body[2] === 'string' && typeof body[16] === 'string');
	uint(body[3]);
	requireValid(body[3] > 0);
	uint(body[8]);
	bytes(body[14], 48);
	bytes(body[15], 48);
	if (BigInt(body[3]) === 1n) requireValid(constantTimeEqual(body[15], new Uint8Array(48)));
	validateDirectoryRev(body[13]);
	const hdr = wire[0];
	return body.length === 17 && body[0] === origin && sameCbor(
		[body[1], body[4], body[5], body[6], body[7], body[9], body[10], body[11], body[12]],
		[hdr[2], hdr[5], hdr[6], hdr[7], hdr[8], computeCiphertextHash(origin, wire), wire[3], computeWireHash(wire), hdr[4]]);
}

function validateDirectoryRev(revisions: DirectoryRev) {
	requireValid(Array.isArray(revisions));
	let last: Uint8Array | undefined;
	for (const row of revisions) {
		requireValid(Array.isArray(row) && row.length === 2 && typeof row[0] === 'string');
		uint(row[1]);
		const key = encodeCbor(row[0]);
		requireValid(!last || compareBytes(last, key) < 0);
		last = key;
	}
}

export function signDeliveryStamp(origin: string, body: StampBody, wire: MessageWire, siteSecret: HybridPair): DeliveryStamp {
	requireValid(matchesWire(origin, body, wire));
	return [body, hybridSign(origin, 'delivery', body, siteSecret)];
}

export function verifyDeliveryStamp(origin: string, stamp: DeliveryStamp, wire: MessageWire, siteKey: HybridPair) {
	try {
		return stamp.length === 2 && matchesWire(origin, stamp[0], wire) && hybridVerify(origin, 'delivery', stamp[0], stamp[1], siteKey);
	} catch {
		return false;
	}
}

// The application resolves these fields from its frozen receipt and historical authorization records.
export interface OpeningAnchor {
	deviceKey: HybridPair;
	siteKey: HybridPair;
	receiptHash: Uint8Array;
	authStateHash: Uint8Array;
	dmUsers: readonly [string, string];
	actorCertChain: Cbor;
	epochAuthProof: Cbor;
}

export type FileOpening = readonly [Uint8Array, Uint8Array, Uint8Array, Manifest];
export type PeerVerification = readonly [string, string, Uint, HybridPair];
export type SelectiveOpening = readonly [MessageWire, StampBody, HybridPair, Uint8Array, Uint8Array, Cbor, Cbor, readonly FileOpening[], PeerVerification | null];
export interface OpeningOptions {
	expectedBody?: MessageBody;
	/** Authenticated ciphertext frames, in manifest order, for one selected stream. */
	frames?: (blobId: Uint8Array) => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
	/** Device resolved independently against the peer's authenticated directory. */
	peer?: PeerDevice;
}

function checkAnchor(origin: string, wire: MessageWire, stamp: DeliveryStamp, anchor: OpeningAnchor) {
	requireValid(wire[0][5] === 'message' && constantTimeEqual(computeDmConvId(origin, ...anchor.dmUsers), wire[0][2]) && anchor.dmUsers.includes(wire[0][7]));
	requireValid(constantTimeEqual(computeReceiptHash(stamp), anchor.receiptHash) && constantTimeEqual(stamp[0][14], anchor.authStateHash) && verifyDeliveryStamp(origin, stamp, wire, anchor.siteKey));
}

export async function createSelectiveOpening(origin: string, ek: Uint8Array, wire: MessageWire, stamp: DeliveryStamp, anchor: OpeningAnchor, selectedIds: readonly Uint8Array[] = [], peerVerification: PeerVerification | null = null): Promise<SelectiveOpening> {
	checkAnchor(origin, wire, stamp, anchor);
	const { body, capabilities } = await decryptAndVerifyMessageWire(origin, ek, wire, anchor.deviceKey);
	const selected = new Set(selectedIds.map(toBase64Url));
	requireValid(selected.size === selectedIds.length);
	const files: FileOpening[] = [];
	for (const capability of capabilities) {
		if (!selected.delete(toBase64Url(capability[0]))) continue;
		const descriptor = body[1].find(([manifest]) => constantTimeEqual(manifest[0], capability[0]))!;
		files.push([...capability, descriptor[0]]);
	}
	requireValid(selected.size === 0);
	const mk = deriveMessageKey(ek, origin, wire[0]);
	const { KB, KF, KC } = deriveMessageSubkeys(mk, origin, wire[0]);
	mk.fill(0);
	KC.fill(0);
	return [wire, stamp[0], stamp[1], KB, KF, anchor.actorCertChain, anchor.epochAuthProof, files, peerVerification];
}

export async function verifySelectiveOpening(origin: string, opening: SelectiveOpening, anchor: OpeningAnchor, options: OpeningOptions = {}) {
	requireValid(opening.length === 9);
	const [wire, stamp, sig, kb, kf, chain, epochProof, files, receipt] = opening;
	checkAnchor(origin, wire, [stamp, sig], anchor);
	requireValid(sameCbor(chain, anchor.actorCertChain) && sameCbor(epochProof, anchor.epochAuthProof));
	const body = await verifyBody(origin, wire, anchor.deviceKey, kb, kf);
	requireValid(options.expectedBody === undefined || sameCbor(body, options.expectedBody));
	const verified = new Set<string>();
	requireValid(Array.isArray(files));
	for (const file of files) {
		requireValid(Array.isArray(file) && file.length === 4 && options.frames);
		const [id, fk, salt, manifest] = file;
		const descriptor = body[1].find(([m]) => constantTimeEqual(m[0], id));
		requireValid(descriptor && sameCbor(manifest, descriptor[0]) && !verified.has(toBase64Url(id)));
		await decryptAttachment(origin, [id, fk, salt], manifest, descriptor[1], options.frames(id), {
			stage: () => undefined, commit: () => undefined, abort: () => undefined,
		});
		verified.add(toBase64Url(id));
	}
	if (receipt !== null) {
		const peer = options.peer;
		requireValid(peer && receipt.length === 4 && sameCbor(receipt.slice(0, 3), [peer.userId, peer.deviceId, peer.directoryRev]));
		requireValid(verifyPeerVerifiedReceipt(origin, wire, [stamp, sig], anchor, peer, receipt[3]));
	}
	return body;
}

export interface PeerDevice {
	userId: string;
	deviceId: string;
	directoryRev: Uint;
	publicKey: HybridPair;
	active: boolean;
	full: boolean;
}

function peerFields(wire: MessageWire, stamp: DeliveryStamp, peer: PeerDevice, anchor: OpeningAnchor) {
	requireValid(peer.active && peer.full && peer.userId !== wire[0][7] && anchor.dmUsers.includes(peer.userId));
	return [wire[0][2], stamp[0][2], computeWireHash(wire), peer.userId, peer.deviceId, peer.directoryRev];
}

export async function signPeerVerifiedReceipt(origin: string, ek: Uint8Array, wire: MessageWire, stamp: DeliveryStamp, anchor: OpeningAnchor, peer: PeerDevice, peerSecret: HybridPair) {
	checkAnchor(origin, wire, stamp, anchor);
	const fields = peerFields(wire, stamp, peer, anchor);
	await decryptAndVerifyMessageWire(origin, ek, wire, anchor.deviceKey);
	return hybridSign(origin, 'peer-verified', fields, peerSecret);
}

export function verifyPeerVerifiedReceipt(origin: string, wire: MessageWire, stamp: DeliveryStamp, anchor: OpeningAnchor, peer: PeerDevice, sig: HybridPair) {
	try {
		checkAnchor(origin, wire, stamp, anchor);
		return hybridVerify(origin, 'peer-verified', peerFields(wire, stamp, peer, anchor), sig, peer.publicKey);
	} catch {
		return false;
	}
}

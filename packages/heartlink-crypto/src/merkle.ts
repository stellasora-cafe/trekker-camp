/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { bytes, compareBytes, concat, constantTimeEqual, encodeCbor, requireValid, sameCbor, toBase64Url, uint } from './cbor.js';
import { domainEncode, sha256, sha384 } from './domain.js';
import type { Cbor, Uint } from './cbor.js';

type Row = readonly Cbor[];
const empty = () => sha256(new Uint8Array());
const inner = (left: Uint8Array, right: Uint8Array) => sha256(concat(Uint8Array.of(1), left, right));
const leaf = (origin: string, tag: string, row: Row) => sha256(concat(Uint8Array.of(0), domainEncode(origin, tag, row)));
const split = (n: number) => 2 ** (Math.ceil(Math.log2(n)) - 1);

function leaves(origin: string, tag: string, rows: readonly Row[]) {
	if (tag === 'kt-log') return rows.map(row => leaf(origin, tag, row));
	const width = tag === 'grant-access' ? 2 : tag === 'envelopes' ? 3 : 1;
	const seen = new Set<string>();
	const items = rows.map(row => {
		requireValid(row.length >= width);
		const key = toBase64Url(encodeCbor(row.slice(0, width)));
		requireValid(!seen.has(key), 'Duplicate logical key');
		seen.add(key);
		return { encoded: encodeCbor(row), hash: leaf(origin, tag, row) };
	});
	return items.sort((a, b) => compareBytes(a.encoded, b.encoded)).map(item => item.hash);
}

function root(hashes: Uint8Array[], offset: number, count: number): Uint8Array {
	if (count === 0) return empty();
	if (count === 1) return hashes[offset];
	const k = split(count);
	return inner(root(hashes, offset, k), root(hashes, offset + k, count - k));
}

// A sorted one-row insertion preserves every previous leaf. Opening the two
// adjacent keys proves that the inserted device ID was absent at this position.
export function verifyDeviceInsertion(origin: string, previousRoot: Uint8Array, nextRoot: Uint8Array, newRow: Row,
	hashes: Uint8Array[], index: number, left: Cbor, right: Cbor) {
	try {
		requireValid(Number.isSafeInteger(index) && index >= 0 && index <= hashes.length);
		hashes.forEach(hash => bytes(hash, 32));
		requireValid(constantTimeEqual(root(hashes, 0, hashes.length), previousRoot));
		requireValid(Array.isArray(newRow) && newRow.length === 3 && typeof newRow[0] === 'string');
		const insertedKey = encodeCbor(newRow[0]);
		for (const [position, neighbor] of [[index - 1, left], [index, right]] as const) {
			if (position < 0 || position === hashes.length) {
				requireValid(neighbor === null);
				continue;
			}
			requireValid(Array.isArray(neighbor) && neighbor.length === 3 && typeof neighbor[0] === 'string');
			requireValid(constantTimeEqual(leaf(origin, 'device', neighbor), hashes[position]));
			const order = compareBytes(encodeCbor(neighbor[0]), insertedKey);
			requireValid(position < index ? order < 0 : order > 0);
		}
		const next = [...hashes.slice(0, index), leaf(origin, 'device', newRow), ...hashes.slice(index)];
		return constantTimeEqual(root(next, 0, next.length), nextRoot);
	} catch {
		return false;
	}
}

export function T(origin: string, tag: string, rows: readonly Row[]): Uint8Array {
	return root(leaves(origin, tag, rows), 0, rows.length);
}

export function buildInclusionProof(origin: string, tag: string, rows: readonly Row[], index: number) {
	requireValid(Number.isSafeInteger(index) && index >= 0 && index < rows.length);
	const hashes = leaves(origin, tag, rows);
	const path: Uint8Array[] = [];

	function visit(offset: number, n: number): void {
		if (n === 1) return;
		const k = split(n);
		if (index < offset + k) {
			visit(offset, k);
			path.push(root(hashes, offset + k, n - k));
		} else {
			visit(offset + k, n - k);
			path.push(root(hashes, offset, k));
		}
	}

	visit(0, rows.length);
	return path;
}

export function verifyInclusionProof(origin: string, tag: string, row: Row, index: number, size: number, path: readonly Uint8Array[], expected: Uint8Array) {
	try {
		requireValid(Number.isSafeInteger(index) && Number.isSafeInteger(size) && index >= 0 && index < size);
		let pos = 0;

		function visit(i: number, n: number): Uint8Array {
			if (n === 1) return leaf(origin, tag, row);
			const k = split(n);
			const left = i < k;
			const child = visit(left ? i : i - k, left ? k : n - k);
			const sibling = path[pos++];
			bytes(sibling, 32);
			return left ? inner(child, sibling) : inner(sibling, child);
		}

		return constantTimeEqual(visit(index, size), expected) && pos === path.length;
	} catch {
		return false;
	}
}

export function buildConsistencyProof(origin: string, tag: string, rows: readonly Row[], oldSize: number) {
	requireValid(Number.isSafeInteger(oldSize) && oldSize >= 0 && oldSize <= rows.length);
	const hashes = leaves(origin, tag, rows);
	const path: Uint8Array[] = [];

	function subproof(start: number, m: number, n: number, known: boolean): void {
		if (m === n) {
			if (!known) path.push(root(hashes, start, n));
			return;
		}
		const k = split(n);
		if (m <= k) {
			subproof(start, m, k, known);
			path.push(root(hashes, start + k, n - k));
		} else {
			subproof(start + k, m - k, n - k, false);
			path.push(root(hashes, start, k));
		}
	}

	if (oldSize > 0) subproof(0, oldSize, rows.length, true);
	return path;
}

export function verifyConsistencyProof(oldSize: number, size: number, oldRoot: Uint8Array, newRoot: Uint8Array, proof: readonly Uint8Array[]) {
	try {
		bytes(oldRoot, 32);
		bytes(newRoot, 32);
		requireValid(Number.isSafeInteger(size) && Number.isSafeInteger(oldSize) && oldSize >= 0 && oldSize <= size);
		if (oldSize === size) return proof.length === 0 && constantTimeEqual(oldRoot, newRoot) && (size !== 0 || constantTimeEqual(oldRoot, empty()));
		if (oldSize === 0) return proof.length === 0 && constantTimeEqual(oldRoot, empty());
		let pos = 0;

		function next() {
			const item = proof[pos++];
			bytes(item, 32);
			return item;
		}

		function rebuild(m: number, n: number, known: boolean): [Uint8Array, Uint8Array] {
			if (m === n) {
				const hash = known ? oldRoot : next();
				return [hash, hash];
			}
			const k = split(n);
			if (m <= k) {
				const [old, current] = rebuild(m, k, known);
				return [old, inner(current, next())];
			}
			const [old, current] = rebuild(m - k, n - k, false);
			const left = next();
			return [inner(left, old), inner(left, current)];
		}

		const [before, after] = rebuild(oldSize, size, true);
		return pos === proof.length && constantTimeEqual(before, oldRoot) && constantTimeEqual(after, newRoot);
	} catch {
		return false;
	}
}

export type SmtTag = 'kt-account' | 'kt-conv';
export type SmtProof = readonly [SmtTag, Uint8Array, Cbor, readonly Uint8Array[]];

export function smtKey(origin: string, tag: SmtTag, identifier: Uint8Array) {
	bytes(identifier, tag === 'kt-account' ? 32 : 48);
	return sha256(domainEncode(origin, tag === 'kt-account' ? 'account-path' : 'conv-path', [identifier]));
}

function position(key: Uint8Array) {
	bytes(key, 32);
	let pos = 1n;
	for (const byte of key) pos = (pos << 8n) | BigInt(byte);
	return pos;
}

function smtLeaf(origin: string, tag: SmtTag, key: Uint8Array, value: Cbor) {
	requireValid(tag === 'kt-account' || tag === 'kt-conv');
	if (value === null) return sha256(domainEncode(origin, 'smt-empty', [tag]));
	requireValid(Array.isArray(value));
	if (tag === 'kt-conv') {
		requireValid(value.length === 1);
		bytes(value[0], 32);
	} else {
		requireValid(value.length === 9);
		for (const i of [0, 1, 3, 5]) uint(value[i]);
		for (const i of [2, 4]) bytes(value[i], 48);
		for (const i of [6, 7, 8]) bytes(value[i], 32);
	}
	return leaf(origin, 'smt-leaf', [tag, key, value]);
}

export class SparseMerkleTree {
	private readonly nodes = new Map<bigint, Uint8Array>();
	private readonly values = new Map<bigint, Cbor>();
	private readonly emptyNodes: Uint8Array[] = [];
	constructor(private readonly origin: string, private readonly tag: SmtTag) {
		this.emptyNodes[256] = smtLeaf(origin, tag, new Uint8Array(), null);
		for (let d = 255; d >= 0; d--) this.emptyNodes[d] = inner(this.emptyNodes[d + 1], this.emptyNodes[d + 1]);
	}

	get root(): Uint8Array {
		return Uint8Array.from(this.nodes.get(1n) ?? this.emptyNodes[0]);
	}

	set(key: Uint8Array, value: Cbor): void {
		let pos = position(key);
		const saved = structuredClone(value);
		let hash: Uint8Array = smtLeaf(this.origin, this.tag, key, saved);
		if (saved === null) this.values.delete(pos);
		else this.values.set(pos, saved);
		for (let depth = 256; depth >= 0; depth--) {
			if (constantTimeEqual(hash, this.emptyNodes[depth])) this.nodes.delete(pos);
			else this.nodes.set(pos, hash);
			if (depth === 0) break;
			const sibling = this.nodes.get(pos ^ 1n) ?? this.emptyNodes[depth];
			hash = pos & 1n ? inner(sibling, hash) : inner(hash, sibling);
			pos >>= 1n;
		}
	}

	proof(key: Uint8Array): SmtProof {
		let pos = position(key);
		const value = this.values.get(pos) ?? null;
		const siblings: Uint8Array[] = [];
		for (let depth = 256; depth > 0; depth--) {
			siblings.push(Uint8Array.from(this.nodes.get(pos ^ 1n) ?? this.emptyNodes[depth]));
			pos >>= 1n;
		}
		return [this.tag, key.slice(), structuredClone(value), siblings];
	}
}

export function verifySmtProof(origin: string, tag: SmtTag, key: Uint8Array, value: Cbor, proof: SmtProof, expectedRoot: Uint8Array) {
	try {
		requireValid(proof.length === 4 && proof[0] === tag && constantTimeEqual(key, proof[1]) && sameCbor(value, proof[2]) && proof[3].length === 256);
		let pos = position(key);
		let hash = smtLeaf(origin, tag, key, value);
		for (const sibling of proof[3]) {
			bytes(sibling, 32);
			hash = pos & 1n ? inner(sibling, hash) : inner(hash, sibling);
			pos >>= 1n;
		}
		return constantTimeEqual(hash, expectedRoot);
	} catch {
		return false;
	}
}

export function computeRosterHash(origin: string, members: readonly Row[]) {
	return sha384(domainEncode(origin, 'roster', [T(origin, 'member', members)]));
}

export function computeAccessHash(origin: string, rosterHash: Uint8Array, directoryRev: readonly Row[], accounts: readonly Row[], grants: readonly Row[], historyVisibleToNewMembers: boolean, minVersion: Uint) {
	return sha384(domainEncode(origin, 'access', [rosterHash, directoryRev, T(origin, 'account-access', accounts), T(origin, 'grant-access', grants), historyVisibleToNewMembers, minVersion]));
}

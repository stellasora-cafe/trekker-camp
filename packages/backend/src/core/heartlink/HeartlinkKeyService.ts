/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { constantTimeEqual, encodeCbor, fromBase64Url, generateHybridSignKeyPair, hashStructure, hkdfSha256, hmacSha256, hybridSign, hybridVerify, signDeliveryStamp, toBase64Url, verifyDeliveryStamp } from '@trekker-camp/heartlink-crypto';
import type { Cbor, DeliveryStamp, MessageWire, NodeId, StampBody } from '@trekker-camp/heartlink-crypto';
import { newTicketClaims, signVaultTicket } from '@trekker-camp/heartlink-vault';
import type { Operation } from '@trekker-camp/heartlink-vault';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { binary, check, pack, pair, tuple, unpack } from './protocol.js';

@Injectable()
export class HeartlinkKeyService {
	public readonly origin: string;
	private readonly keys = new Map<string, ReturnType<typeof generateHybridSignKeyPair>>();

	constructor(@Inject(DI.config) config: Config) {
		this.origin = new URL(config.url).origin;
	}

	private key(role: 'delivery' | 'directory' | 'vault' | 'moderation') {
		let key = this.keys.get(role);
		if (!key) {
			const value = process.env[`HEARTLINK_${role.toUpperCase()}_SEED`];
			const seed = value ? fromBase64Url(value) : process.env.NODE_ENV === 'test' ? new Uint8Array(64).fill({ delivery: 1, directory: 2, vault: 3, moderation: 4 }[role]) : null;
			if (seed?.length !== 64) throw new Error(`Missing or invalid Heartlink ${role} signing seed.`);
			key = generateHybridSignKeyPair(seed.slice(0, 32), seed.slice(32));
			seed.fill(0);
			this.keys.set(role, key);
		}
		return key;
	}

	public get stampKeyId() {
		return toBase64Url(hashStructure(this.key('delivery').publicKey));
	}

	public publicKeys() {
		return { delivery: pack(this.key('delivery').publicKey), directory: pack(this.key('directory').publicKey), vault: pack(this.key('vault').publicKey), moderation: process.env.HEARTLINK_MODERATION_PUBLIC_KEY ?? (process.env.HEARTLINK_MODERATION_SEED || process.env.NODE_ENV === 'test' ? this.moderationPublicKey() : null) };
	}

	public stamp(body: StampBody, wire: MessageWire) {
		return signDeliveryStamp(this.origin, body, wire, this.key('delivery').secretKey);
	}

	public verify(stamp: DeliveryStamp, wire: MessageWire) {
		return verifyDeliveryStamp(this.origin, stamp, wire, this.key('delivery').publicKey);
	}

	public verifyControl(body: Cbor, signature: Cbor) {
		return hybridVerify(this.origin, 'delivery', body, pair(signature), this.key('delivery').publicKey);
	}

	public signTermination(body: Cbor) {
		return hybridSign(this.origin, 'room-end', body, this.key('moderation').secretKey);
	}

	public signCaseBinding(body: Cbor) {
		return hybridSign(this.origin, 'case-key', body, this.key('moderation').secretKey);
	}

	public moderationPublicKey() {
		return pack(this.key('moderation').publicKey);
	}

	public signControl(body: Cbor) {
		return hybridSign(this.origin, 'delivery', body, this.key('delivery').secretKey);
	}

	public get directoryKeyId() {
		return toBase64Url(hashStructure(this.key('directory').publicKey));
	}

	public signDirectoryHead(head: Cbor) {
		return hybridSign(this.origin, 'kt-sth', head, this.key('directory').secretKey);
	}

	public signDirectory(event: Cbor) {
		return hybridSign(this.origin, 'kt-event', event, this.key('directory').secretKey);
	}

	public signAuthorizedKey(body: Cbor) {
		return hybridSign(this.origin, 'vault-authorized-key', body, this.key('directory').secretKey);
	}

	private cursorMac(fields: Cbor) {
		const key = hkdfSha256(this.key('delivery').secretKey[0], this.origin, 'page-cursor-key', []);
		try {
			return hmacSha256(key, encodeCbor(fields));
		} finally {
			key.fill(0);
		}
	}

	public pageCursor(scope: readonly Cbor[], position: string) {
		return pack([position, this.cursorMac([...scope, position])]);
	}

	public readCursor(scope: readonly Cbor[], cursor: string) {
		const [position, mac] = tuple(unpack(cursor), 2);
		check(typeof position === 'string' && /^[0-9]{1,19}$/.test(position));
		check(constantTimeEqual(binary(mac, 32), this.cursorMac([...scope, position])));
		return position;
	}

	public signVaultTicket(userId: string, op: Operation, node: NodeId) {
		return pack(signVaultTicket(newTicketClaims(this.origin, userId, op, node), this.key('vault').secretKey));
	}
}

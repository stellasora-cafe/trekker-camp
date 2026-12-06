/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	computeEpochCommit, decodeCbor, decryptAndVerifyMessageWire, fromBase64Url, hashStructure,
	hybridVerify, sameCbor, sha384, toBase64Url, unwrapKey, verifyDeliveryStamp, verifyEpochCommit,
} from '@trekker-camp/heartlink-crypto';
import type {
	Cbor, DeliveryStamp, Envelope, EpochCommit, HybridPair, MessageWire, Sealed, StampBody,
} from '@trekker-camp/heartlink-crypto';
import { assertAgent, HeartlinkAgentError, verified } from './errors.js';
import type { AgentKeyStore } from './keystore.js';
import type { AgentApi, AgentDelegation } from './transport.js';

export interface AgentMessage {
	id: string;
	convId: string;
	convSeq: string;
	fromUserId: string;
	senderDeviceId: string;
	createdAt: number;
	text: string | null;
}

export type AgentSendReceipt = Omit<AgentMessage, 'text'> & { clientMsgId: string };

export interface WireProjection {
	convId: string;
	convSeq: string;
	wire: string | null;
	stampBody: string;
	serverStamp: string;
}

export interface TimelineEntry extends WireProjection {
	id: string;
	encryptionVersion?: number;
	itemType?: 'message' | 'control' | 'tombstone';
}

interface EpochRecord {
	convId: string;
	epoch: number;
	commitHash: string;
	manifest: string;
	membershipAuth: string;
	stampBody: string;
	serverStamp: string;
}

interface EnvelopeRecord {
	convId: string;
	epoch: number;
	recipientKind: 'account' | 'agent';
	recipientId: string;
	keyGen: number;
	recipientKeyHash: string;
	kemCt: string;
	sealedKey: string;
}

export interface AgentEpoch {
	epoch: number;
	hash: string;
	key: Uint8Array;
}

export function unpack<T extends Cbor>(value: string): T {
	return decodeCbor(fromBase64Url(value)) as T;
}

export class AgentMessages {
	#origin: string;
	#userId: string;
	#delegation?: AgentDelegation;
	#api: AgentApi;
	#keyStore: AgentKeyStore;
	#epochs = new Map<string, Promise<AgentEpoch>>();

	constructor(origin: string, userId: string, delegation: AgentDelegation | undefined, api: AgentApi, keyStore: AgentKeyStore) {
		this.#origin = origin;
		this.#userId = userId;
		this.#delegation = delegation;
		this.#api = api;
		this.#keyStore = keyStore;
	}

	async head(convId: string) {
		const head = await this.#api.request<{ items: EpochRecord[]; currentEpoch: number; headHash: string; pendingRekey: boolean }>(
			'heartlink/epochs/get', { convId, limit: 1 });
		assertAgent(Number.isSafeInteger(head?.currentEpoch) && head.currentEpoch > 0 && typeof head.headHash === 'string' &&
			typeof head.pendingRekey === 'boolean' && Array.isArray(head.items), 'TAMPERED_REJECTED');
		assertAgent(!head.pendingRekey, 'REKEY_REQUIRED');
		return this.#epoch(convId, head.currentEpoch, head.headHash, head.items.find(item => item.epoch === head.currentEpoch));
	}

	async #epoch(convId: string, epoch: number, hash: string, record?: EpochRecord): Promise<AgentEpoch> {
		const cacheKey = convId + ':' + epoch + ':' + hash;
		const cached = this.#epochs.get(cacheKey);
		if (cached) return cached;
		const pending = this.#openEpoch(convId, epoch, hash, record);
		this.#epochs.set(cacheKey, pending);
		try {
			return await pending;
		} catch (error) {
			this.#epochs.delete(cacheKey);
			throw error;
		}
	}

	async #openEpoch(convId: string, epoch: number, hash: string, record?: EpochRecord): Promise<AgentEpoch> {
		if (!record) {
			const page = await this.#api.request<{ items: EpochRecord[] }>('heartlink/epochs/get', { convId, fromEpoch: epoch, limit: 1 });
			record = page?.items?.find(item => item.epoch === epoch);
		}
		assertAgent(record, 'KEY_UNAVAILABLE');
		const found = record;
		const { commit, rows } = await verified(async () => {
			const commit = unpack<EpochCommit>(found.manifest);
			const [header] = commit;
			const stamp = unpack<readonly Cbor[]>(found.stampBody);
			const deliveryKey = await this.#keyStore.getDeliveryKey(stamp[16] as string);
			assertAgent(deliveryKey, 'KEY_UNAVAILABLE');
			assertAgent(found.convId === convId && found.epoch === epoch && found.commitHash === hash &&
				toBase64Url(header[0]) === convId && Number(header[1]) === epoch && toBase64Url(hashStructure(commit)) === hash &&
				stamp[0] === this.#origin && sameCbor(stamp[1], header[0]) && stamp[4] === 'epoch' &&
				stamp[7] === header[9] && sameCbor(stamp[11], hashStructure(commit)) &&
				hybridVerify(this.#origin, 'delivery', stamp, unpack<HybridPair>(found.serverStamp), deliveryKey), 'TAMPERED_REJECTED');
			const [, rows] = unpack<readonly [Cbor, readonly (readonly Cbor[])[]]>(found.membershipAuth);
			return { commit, rows };
		});
		const envelopePage = await this.#api.request<{ items: EnvelopeRecord[]; hasMore: boolean; cursor: string }>(
			'heartlink/envelopes/list', { convId, fromEpoch: epoch, limit: 100 });
		return verified(async () => {
			const stamp = unpack<StampBody>(found.stampBody);
			const signer = await this.#keyStore.getSigningKey({
				userId: stamp[6], deviceId: commit[0][9], issuedAt: Number(stamp[8]), convId,
			});
			assertAgent(signer, 'KEY_UNAVAILABLE');
			const kind = this.#delegation ? 'agent' : 'account';
			const id = this.#delegation?.delegationId ?? this.#userId;
			assertAgent(Array.isArray(envelopePage?.items), 'TAMPERED_REJECTED');
			for (const entry of envelopePage.items) {
				if (entry.convId !== convId || entry.epoch !== epoch || entry.recipientKind !== kind || entry.recipientId !== id) continue;
				const kem = await this.#keyStore.getKemKey({ kind, id, keyGen: entry.keyGen });
				if (!kem) continue;
				assertAgent(toBase64Url(sha384(kem.publicKey)) === entry.recipientKeyHash, 'TAMPERED_REJECTED');
				const key = await unwrapKey(this.#origin, kem.secretKey, kem.publicKey,
					[fromBase64Url(entry.kemCt), unpack<Sealed>(entry.sealedKey)] satisfies Envelope,
					['epoch-key', hashStructure(commit[0]), kind, id, entry.keyGen]);
				if (!verifyEpochCommit(this.#origin, commit, signer, key, rows)) {
					key.fill(0);
					throw new HeartlinkAgentError('TAMPERED_REJECTED');
				}
				return { epoch, hash, key };
			}
			throw new HeartlinkAgentError('KEY_UNAVAILABLE');
		});
	}

	async preparedDm(peerId: string, convId: string) {
		let material;
		try {
			material = await this.#keyStore.getInitialDm?.(peerId);
		} catch {
			throw new HeartlinkAgentError('KEYSTORE_ERROR');
		}
		if (!material) return undefined;
		return verified(() => {
			const commit = unpack<EpochCommit>(material.initialCommit.commit);
			const header = commit[0];
			assertAgent(header[1] === 1 && header[4] === 'genesis' && toBase64Url(header[0]) === convId &&
				sameCbor(computeEpochCommit(material.epochKey, this.#origin, header[0], 1, header[2], header[6], header[7]), header[8]), 'TAMPERED_REJECTED');
			return { epoch: 1, hash: toBase64Url(hashStructure(commit)), key: material.epochKey, initialCommit: material.initialCommit };
		});
	}

	async #receipt(id: string, convId: string, entry: WireProjection) {
		return verified(async () => {
			assertAgent(entry?.wire && entry.convId === convId, 'TAMPERED_REJECTED');
			const wire = unpack<MessageWire>(entry.wire);
			const stamp: DeliveryStamp = [unpack<StampBody>(entry.stampBody), unpack<HybridPair>(entry.serverStamp)];
			const key = await this.#keyStore.getDeliveryKey(stamp[0][16]);
			assertAgent(key, 'KEY_UNAVAILABLE');
			assertAgent(stamp[0][2] === id && toBase64Url(wire[0][2]) === convId && String(stamp[0][3]) === entry.convSeq &&
				verifyDeliveryStamp(this.#origin, stamp, wire, key), 'TAMPERED_REJECTED');
			return {
				wire,
				message: {
					id, convId, convSeq: entry.convSeq, fromUserId: wire[0][7], senderDeviceId: wire[0][8], createdAt: Number(stamp[0][8]),
				},
			};
		});
	}

	async acknowledge(entry: TimelineEntry, convId: string, wire: string, clientMsgId: string): Promise<AgentSendReceipt> {
		assertAgent(entry?.wire === wire && typeof entry.id === 'string', 'TAMPERED_REJECTED');
		const { message } = await this.#receipt(entry.id, convId, entry);
		return { ...message, clientMsgId };
	}

	async decrypt(id: string, convId: string, entry: WireProjection, peerId?: string): Promise<AgentMessage> {
		const { wire, message } = await this.#receipt(id, convId, entry);
		const header = wire[0];
		assertAgent(header[5] === 'message' && (peerId === undefined || header[7] === this.#userId || header[7] === peerId), 'TAMPERED_REJECTED');
		const signer = await verified(() => this.#keyStore.getSigningKey({
			userId: header[7], deviceId: header[8], delegationId: header[9], issuedAt: message.createdAt, convId,
		}));
		assertAgent(signer, 'KEY_UNAVAILABLE');
		const { key } = await this.#epoch(convId, Number(header[3]), toBase64Url(header[4]));
		const { body } = await verified(() => decryptAndVerifyMessageWire(this.#origin, key, wire, signer));
		return { ...message, text: body[0][0] };
	}
}

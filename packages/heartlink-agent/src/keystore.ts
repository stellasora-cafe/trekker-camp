/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { HybridPair } from '@trekker-camp/heartlink-crypto';

export interface AgentDevice {
	id: string;
	signingSecret: HybridPair;
}

export interface AgentSigner {
	userId: string;
	deviceId: string;
	/** Undefined when the signed epoch receipt identifies the signer by device ID. */
	delegationId?: string | null;
	/** The signed receipt time, used to resolve the historically authorized key. */
	issuedAt: number;
	convId: string;
}

export interface AgentKemRecipient {
	kind: 'account' | 'agent';
	id: string;
	keyGen: number;
}

export interface AgentKemKey {
	publicKey: Uint8Array;
	secretKey: Uint8Array;
}

/** Storage is private to the SDK. Writes must be atomic and reads must return byte copies. */
export interface AgentKeyStorage {
	read(key: string): Promise<Uint8Array | undefined>;
	write(key: string, value: Uint8Array): Promise<void>;
}

export interface InitialDmEpoch {
	epochKey: Uint8Array;
	initialCommit: {
		expectedParent: string;
		expectedAccessRev: number;
		commit: string;
		opId: string;
		envelopes: { recipientId: string; envelope: string }[];
	};
}

export interface AgentKeyStore extends AgentKeyStorage {
	getDevice(): Promise<AgentDevice>;
	getDeliveryKey(keyId: string): Promise<HybridPair | undefined>;
	/** Resolve from locally trusted identity/delegation material. */
	getSigningKey(signer: AgentSigner): Promise<HybridPair | undefined>;
	getKemKey(recipient: AgentKemRecipient): Promise<AgentKemKey | undefined>;
	/** Optional prepared genesis from verified participant and delegation directory data. */
	getInitialDm?(peerId: string): Promise<InitialDmEpoch | undefined>;
}

export interface AgentKeyMaterial {
	device: AgentDevice;
	deliveryKey: (keyId: string) => HybridPair | undefined | Promise<HybridPair | undefined>;
	signingKey: (signer: AgentSigner) => HybridPair | undefined | Promise<HybridPair | undefined>;
	kemKey: (recipient: AgentKemRecipient) => AgentKemKey | undefined | Promise<AgentKemKey | undefined>;
	initialDm?: (peerId: string) => InitialDmEpoch | undefined | Promise<InitialDmEpoch | undefined>;
}

export class MemoryAgentKeyStore implements AgentKeyStore {
	#data = new Map<string, Uint8Array>();
	#material: AgentKeyMaterial;

	constructor(material: AgentKeyMaterial) {
		this.#material = material;
	}

	async getDevice() { return this.#material.device; }
	async getDeliveryKey(keyId: string) { return this.#material.deliveryKey(keyId); }
	async getSigningKey(signer: AgentSigner) { return this.#material.signingKey(signer); }
	async getKemKey(recipient: AgentKemRecipient) { return this.#material.kemKey(recipient); }
	async getInitialDm(peerId: string) { return this.#material.initialDm?.(peerId); }

	async read(key: string): Promise<Uint8Array | undefined> {
		return this.#data.get(key)?.slice();
	}

	async write(key: string, value: Uint8Array) {
		this.#data.get(key)?.fill(0);
		this.#data.set(key, value.slice());
	}
}

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { decodeCbor, fromBase64Url, generateHybridSignKeyPair, requireValid, sameCbor } from '@trekker-camp/heartlink-crypto';
import type { NodeId } from '@trekker-camp/heartlink-crypto';
import { name, pair, route } from '../core/protocol.js';
import type { NodeConfig } from '../core/protocol.js';
import type { VaultNodeStore } from '../core/store.js';
import { VaultNodeEngine } from '../core/vault-engine.js';
import { KtWitnessEngine } from '../core/witness-engine.js';
import type { WitnessConfig } from '../core/witness-engine.js';

export interface VaultEnv {
	VAULT_CONFIG: string;
	VAULT_NODE_SEEDS: string;
	VAULT_WITNESS_SEEDS?: string;
	[key: `VAULT_CONFIG_${number}`]: string | undefined;
}

function publicConfig(env: VaultEnv) {
	let json = env.VAULT_CONFIG;
	for (let i = 1; env[`VAULT_CONFIG_${i}`] !== undefined; i++) json += env[`VAULT_CONFIG_${i}`];
	return JSON.parse(json);
}

const key = (encoded: string) => pair(decodeCbor(fromBase64Url(encoded)));

export function ticketConfig(env: VaultEnv, nodeId: NodeId) {
	const data = publicConfig(env);
	return { origin: data.origin as string, providerId: name(data.providerId), profileId: name(data.profileId), nodeId, ticketKey: key(data.ticketKey) };
}

export function readConfig(env: VaultEnv, nodeId: NodeId) {
	const data = publicConfig(env);
	const signingKeys = (encoded: string) => generateHybridSignKeyPair(...key(encoded));
	const identity = signingKeys(env.VAULT_NODE_SEEDS);
	requireValid(sameCbor(identity.publicKey, key(data.nodeKeys[nodeId])));
	requireValid(new URL(data.origin).origin === data.origin && new URL(data.origin).protocol === 'https:');
	const vault: NodeConfig = {
		origin: data.origin, providerId: name(data.providerId), profileId: name(data.profileId), nodeId,
		nodeSecret: identity.secretKey, ticketKey: key(data.ticketKey), maxAttempts: data.maxAttempts,
		nodeKeys: { vps: key(data.nodeKeys.vps), cf: key(data.nodeKeys.cf), vercel: key(data.nodeKeys.vercel) },
		async authorizedKey(user, role, id) {
			const accounts = data.authorizedKeys;
			const keys = Object.hasOwn(accounts, user) ? accounts[user][role] : null;
			return keys && Object.hasOwn(keys, id) ? key(keys[id]) : null;
		},
	};
	let witness: WitnessConfig | undefined;
	if (nodeId !== 'vps') {
		requireValid(env.VAULT_WITNESS_SEEDS);
		witness = {
			origin: vault.origin, nodeId, logId: name(data.logId), keyId: name(data.directoryKeyId), directoryKey: key(data.directoryKey),
			setId: name(data.setId), witnessSecret: signingKeys(env.VAULT_WITNESS_SEEDS).secretKey, resetAuthority: data.resetAuthority ? key(data.resetAuthority) : undefined,
		};
	}
	return { vault, witness };
}
export function nodeHandler(store: VaultNodeStore, config: ReturnType<typeof readConfig>) {
	const vault = new VaultNodeEngine(config.vault, store);
	const witness = config.witness && new KtWitnessEngine(config.witness, store);
	return (req: Request) => witness && route(req.url)?.action.startsWith('witness/') ? witness.fetch(req) : vault.fetch(req);
}

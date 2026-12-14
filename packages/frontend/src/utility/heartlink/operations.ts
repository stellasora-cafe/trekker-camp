/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { verifySth } from '@trekker-camp/heartlink-vault';
import { AccountKeys, pack, unpack } from './account-keys.js';
import { coversDm, day, renewAgents } from './agent-renewer.js';
import { downloadAttachment, copyDriveAttachment, uploadAttachment } from './attachments-client.js';
import { caseOperations } from './cases.js';
import { ChatClient, VerifiedHistory } from './chat.js';
import { Conversations } from './conversations.js';
import { DirectoryClient, eventOf, grantRoots, nextDirectorySignature } from './directory.js';
import { disclosureOperations } from './disclosure.js';
import { AccountStore } from './idb-store.js';
import { roomOperations } from './rooms.js';
import { LocalSearchIndex } from './search-index.js';
import type { VaultPins } from './account-keys.js';
import type { AgentEpoch, AgentGrant, AgentManifest } from './agent-renewer.js';
import type { ApiTransport } from './transport.js';
import type { SearchMessage } from './search-index.js';

export interface RuntimePins { vault?: VaultPins; deliveryKey?: hl.HybridPair; directoryKey?: hl.HybridPair; moderation?: hl.HybridPair }

function parseEnvPins(): RuntimePins {
	const raw = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_HEARTLINK_PINS;
	if (!raw) return {};
	try {
		const data = JSON.parse(raw) as {
			vault?: { profileId: string; providerId: string; nodeKeys: Record<'vps' | 'cf' | 'vercel', string> };
			deliveryKey?: string;
			directoryKey?: string;
			moderation?: string;
		};
		const toPair = (encoded: string) => unpack(encoded) as hl.HybridPair;
		return {
			...(data.vault ? {
				vault: {
					profileId: data.vault.profileId,
					providerId: data.vault.providerId,
					nodeKeys: {
						vps: toPair(data.vault.nodeKeys.vps),
						cf: toPair(data.vault.nodeKeys.cf),
						vercel: toPair(data.vault.nodeKeys.vercel),
					},
				},
			} : {}),
			...(data.deliveryKey ? { deliveryKey: toPair(data.deliveryKey) } : {}),
			...(data.directoryKey ? { directoryKey: toPair(data.directoryKey) } : {}),
			...(data.moderation ? { moderation: toPair(data.moderation) } : {}),
		};
	} catch {
		return {};
	}
}

export async function openSession(origin: string, userId: string, pins: RuntimePins = {}) {
	const merged: RuntimePins = { ...parseEnvPins(), ...pins };
	const store = await AccountStore.open(origin, userId);
	try {
		return { store, account: new AccountKeys(origin, userId, store, merged.vault), search: await LocalSearchIndex.open(store), pins: merged, history: new VerifiedHistory() };
	} catch (error) {
		store.close();
		throw error;
	}
}
export type WorkerSession = Awaited<ReturnType<typeof openSession>>;

export function operations({ account, store, search, pins, history }: WorkerSession, api: ApiTransport, signal: AbortSignal) {
	const { origin, userId } = account;
	const directory = new DirectoryClient(account, api, signal, pins);
	const conversations = new Conversations(account, directory);
	const chat = new ChatClient(directory, conversations, search, history);

	async function retrySend(requestId: string, suppliedKey?: hl.HybridPair) {
		const key = await directory.siteKey('delivery');
		if (suppliedKey) hl.requireValid(hl.sameCbor(key, suppliedKey));
		return conversations.submitFrozen(api, signal, requestId, key);
	}

	async function delegation(grant: AgentGrant, serial: number, now: number) {
		const [root] = await account.keys();
		hl.requireValid(root[0] === grant.identityGen && !grant.revoked && Number.isSafeInteger(serial) && serial >= 1);
		const scope = grant.scopeKind === 'allowlist_peers' ? hl.T(origin, 'allow-peer', grant.scopeValues.map(id => {
			const salt = grant.peerSalts?.[id];
			hl.bytes(salt, 32);
			return [id, salt];
		})) : grant.scopeValues;
		hl.requireValid(grant.scopeKind !== 'all_dms' || grant.scopeValues.length === 0);
		hl.requireValid(grant.scopeKind !== 'single_conversation' || grant.scopeValues.length === 1);
		const body = [1, origin, userId, root[0], grant.delegationId, grant.agentDeviceId, grant.signingPk, grant.kemPk, grant.tokenBindingId,
			grant.mode, grant.scopeKind, scope, grant.historyMode, now, now + 7 * day, serial];
		return pack([body, hl.hybridSign(origin, 'delegation', body, root[3])]);
	}

	async function agentEnvelopes(grant: AgentGrant, missing: AgentEpoch[]) {
		return Promise.all(missing.map(async dm => {
			hl.requireValid(coversDm(grant, dm));
			const expected = hl.computeDmConvId(origin, userId, dm.peerId);
			const { key, header } = await conversations.epoch(dm.epochHash);
			hl.requireValid(hl.sameCbor(expected, header[0]) && hl.toBase64Url(expected) === dm.convId);
			const ctx = ['epoch-key', hl.hashStructure(header), 'agent', grant.delegationId, grant.identityGen];
			return { convId: dm.convId, epoch: Number(header[1]), envelope: pack(await hl.wrapKey(origin, grant.kemPk, key, ctx)) };
		}));
	}

	async function management(grant: AgentGrant, delegCert: string, envelopes: AgentEnvelope[], operation: 'renew' | 'issue') {
		const [root, , deviceId, , deviceSecret] = await account.keys();
		const dir = await directory.get(userId);
		const { directoryRev, securityRev } = dir.identity;
		hl.requireValid(dir.identity.ik === pack(root[2]) && grant.securityRev === securityRev && root[0] === dir.identity.identityGen, 'HEARTLINK_CONFLICT');
		const existing = await directory.ownGrants(dir);
		const active = existing.filter(g => g.delegationId !== grant.delegationId);
		const scopeValues = grant.scopeKind === 'allowlist_peers' ? grant.scopeValues.map(id => [id, hl.toBase64Url(grant.peerSalts![id])]) : grant.scopeValues;
		const roots = grantRoots(origin, userId, [...active, { ...grant, scopeValues, cert: delegCert }], root[2]);
		const [, committed] = eventOf(dir.kt.event);
		const value = [...committed];
		value[0] = directoryRev + 1;
		value[5] = securityRev + 1;
		[value[7], value[8]] = roots;
		const opId = crypto.randomUUID();
		const fields = [userId, operation, grant.delegationId, opId, directoryRev, securityRev, [delegCert, envelopes.map(e => [e.convId, e.epoch, e.envelope])]];
		return { opId, deviceId, delegationId: grant.delegationId, delegCert, envelopes, expectedDirectoryRev: directoryRev, expectedSecurityRev: securityRev,
			directorySignature: nextDirectorySignature(account, dir, 'delegation', value, root[3]), signature: pack(hl.hybridSign(origin, 'agent-management', fields, deviceSecret)) };
	}

	async function prepareOAuthDelegationPayload({ grant, delegCert, envelopes, agentProof }: DelegationInput) {
		// The agent signs the frozen certificate and envelopes returned by prepareDelegation.
		const [body] = unpack(delegCert) as readonly [readonly hl.Cbor[], hl.HybridPair];
		hl.requireValid(body[15] === 1 && delegCert === await delegation(grant, 1, Number(body[13])));
		const peers = grant.scopeKind === 'allowlist_peers' ? grant.scopeValues.map(id => ({ userId: id, salt: hl.toBase64Url(grant.peerSalts![id]) })) : [];
		const heartlinkDelegation = { ...await management(grant, delegCert, envelopes, 'issue'), agentProof, peers };
		return { heartlinkDelegation, heartlink_delegation: JSON.stringify(heartlinkDelegation) };
	}

	async function renew(manifest: AgentManifest) {
		await renewAgents(manifest, async (grant, due, missing, now) => {
			if (await store.transaction('readonly', tx => tx.get('revoked-agent:' + grant.delegationId))) return;
			const id = 'lease:' + grant.delegationId;
			const cached = await store.loadSecret(id);
			if (cached) {
				const [gen, rev, serial, issued] = hl.decodeCbor(cached) as readonly number[];
				if (gen === grant.identityGen && rev === grant.securityRev && serial > grant.serial) {
					grant = { ...grant, serial, lastRenewedAt: issued, expiresAt: issued + 7 * day };
					due = now - issued >= day || grant.expiresAt - now <= 5 * day;
				}
			}
			const envelopes = await agentEnvelopes(grant, missing);

			if (due) {
				const delegCert = await delegation(grant, grant.serial + 1, now);
				await api('heartlink/agents/renew', { ...await management(grant, delegCert, envelopes, 'renew'), expectedSerial: grant.serial }, signal);
				await store.saveSecret(id, hl.encodeCbor([grant.identityGen, grant.securityRev, grant.serial + 1, now]));
			} else {
				const [, , deviceId, , secret] = await account.keys();
				for (const envelope of envelopes) {
					const fields = [userId, grant.delegationId, grant.serial, envelope.convId, envelope.epoch, hl.hashStructure(unpack(envelope.envelope))];
					await api('heartlink/envelopes/grant', { ...envelope, deviceId, signature: pack(hl.hybridSign(origin, 'agent-grant', fields, secret)),
						delegationId: grant.delegationId, expectedSerial: grant.serial }, signal);
				}
			}
		});
	}

	async function syncAgentManifest(page: hl.Sealed) {
		const [root] = await account.keys();
		const ctx = [userId, root[0]];
		const key = hl.hkdfSha256(root[1], origin, 'manifest', ctx);
		const bytes = await hl.open(key, origin, ['manifest-agents', ...ctx], page);
		const manifest: AgentManifest = JSON.parse(new TextDecoder().decode(bytes), (_key, value) =>
			value && typeof value === 'object' && typeof value.bytes === 'string' ? hl.fromBase64Url(value.bytes) : value);
		hl.requireValid(manifest.identityGen === root[0] && Number.isSafeInteger(manifest.revision) && manifest.revision > 0);
		await store.saveAgentManifest(hl.encodeCbor(page), manifest.revision, hl.toBase64Url(hl.sha384(bytes)), manifest.grants.filter(g => g.revoked).map(g => g.delegationId));
		await renew(manifest);
	}

	return {
		localState: () => account.localState(),
		checkDevice: () => account.checkDevice(directory),
		inboxNeedsRenewal: () => account.renewInbox(directory),
		renewInbox: (auth: { password: string; token?: string }) => account.renewInbox(directory, auth),
		generateIdentity: (opId: string) => account.generate(opId),
		preparePin: account.preparePin.bind(account, directory),
		prepareRegistration: account.prepareRegistration.bind(account),
		clearPinPreparation: () => account.clearPreparation(),
		completeOnboardingWithPin: account.onboard.bind(account, directory),
		recoverDeviceWithPin: account.recoverDevice.bind(account, directory),
		rotatePinWithCurrentDevice: account.rotate.bind(account, directory),
		getVerifiedContactInfo: async (peerId: string) => (await directory.contacts(peerId)).info,
		verifyAndPersistContactQr: directory.verifyQr.bind(directory),
		registerOrRotatePin: (pin: string, rootHash: Uint8Array, activeGen: number) => account.changePin(api, signal, pin, rootHash, activeGen),
		resumePinChange: () => account.resumePin(api, signal),
		recoverPin: account.recoverPin.bind(account, api, signal),
		wrapRecoverySlot: account.wrapSlot.bind(account),
		recoverSlot: account.recoverSlot.bind(account),
		verifyWitnesses: account.witnesses.bind(account, api, signal),
		verifySth: (config: Omit<Parameters<typeof verifySth>[0], 'origin'>, sth: hl.Cbor) => verifySth({ ...config, origin }, sth),
		verifyConsistencyProof: hl.verifyConsistencyProof, verifySmtProof: hl.verifySmtProof.bind(null, origin),
		verifyInclusionProof: hl.verifyInclusionProof.bind(null, origin),
		computeDmConvId: hl.computeDmConvId.bind(null, origin), computeRoomConvId: hl.computeRoomConvId.bind(null, origin),
		computeRosterHash: hl.computeRosterHash.bind(null, origin), computeAccessHash: hl.computeAccessHash.bind(null, origin),
		formatContactCode: hl.formatPublicContactCode.bind(null, origin), encodeContactQr: hl.encodeContactQrPayload.bind(null, origin),
		verifyContactQr: (qr: Uint8Array, a: hl.Contact, b: hl.Contact) => hl.decodeAndVerifyContactQrPayload(qr, origin, a, b),
		createEpoch: conversations.create.bind(conversations), acceptEpoch: conversations.accept.bind(conversations),
		encryptMessage: conversations.encrypt.bind(conversations), decryptMessage: conversations.decrypt.bind(conversations),
		prepareSend: conversations.prepareSend.bind(conversations), retrySend,
		pendingSends: () => store.transaction('readonly', async tx => (await tx.keys('secret:outgoing:')).map(k => k.slice('secret:outgoing:'.length))),
		rewrapRoomHistory: conversations.history.bind(conversations),
		acceptRoomHistory: conversations.acceptHistory.bind(conversations),
		...roomOperations(account, conversations), ...disclosureOperations(account, conversations, pins.moderation),
		...caseOperations(chat),
		sendDmRequest: chat.sendDmRequest.bind(chat),
		sendEncryptedMessage: chat.sendEncryptedMessage.bind(chat),
		sendEncryptedReaction: chat.sendEncryptedReaction.bind(chat),
		sendEncryptedDelete: chat.sendEncryptedDelete.bind(chat),
		decryptChatMessage: chat.decryptChatMessage.bind(chat),
		createEncryptedRoom: chat.createRoom.bind(chat),
		decryptRoomInfo: chat.decryptRoomInfo.bind(chat),
		buildAndSubmitRoomUpdate: chat.updateRoom.bind(chat),
		inviteToEncryptedRoom: chat.inviteToRoom.bind(chat),
		joinEncryptedRoom: chat.joinRoom.bind(chat),
		leaveEncryptedRoom: chat.leaveRoom.bind(chat),
		shareRoomHistory: chat.shareRoomHistory.bind(chat),
		terminateEncryptedRoom: chat.terminateRoom.bind(chat),
		prepareOAuthDelegationPayload,
		signDelegation: (grant: AgentGrant) => delegation(grant, 1, Date.now()),
		async prepareDelegation(grant: AgentGrant, missing: AgentEpoch[]) {
			const now = Date.now();
			return { delegCert: await delegation(grant, 1, now), envelopes: await agentEnvelopes(grant, missing),
				manifestEntry: { ...grant, autoRenew: true, serial: 1, lastRenewedAt: now, expiresAt: now + 7 * day } };
		},
		async sealAgentManifest(manifest: AgentManifest) {
			const [root] = await account.keys();
			const ctx = [userId, root[0]];
			const value = JSON.stringify(manifest, (_key, v) => v instanceof Uint8Array ? { bytes: hl.toBase64Url(v) } : v);
			return hl.seal(hl.hkdfSha256(root[1], origin, 'manifest', ctx), origin, ['manifest-agents', ...ctx], new TextEncoder().encode(value));
		},
		syncAgentManifest,
		async resumeAgents() {
			const page = await store.loadSecret('agent-manifest');
			if (page) await syncAgentManifest(hl.decodeCbor(page) as hl.Sealed);
		},
		uploadAttachment: (convId: string, blob: Blob) => uploadAttachment(origin, api, convId, blob, signal),
		copyDriveAttachment: (convId: string, id: string) => copyDriveAttachment(origin, api, convId, id, signal),
		downloadAttachment: (convId: string, stream: Parameters<typeof downloadAttachment>[3]) => downloadAttachment(origin, api, convId, stream, signal),
		indexMessage: (conv: string, msg: SearchMessage) => search.add(conv, msg, signal),
		syncSearchPage: chat.syncSearchPage.bind(chat),
		search: (conv: string | null, query: string) => search.search(conv, query, signal), tombstone: search.tombstone.bind(search),
		pruneThrough: search.pruneThrough.bind(search), setIndexProgress: search.setProgress.bind(search), indexProgress: search.progress.bind(search),
		saveDraft: store.saveDraft.bind(store), loadDraft: store.loadDraft.bind(store), clearDraft: store.clearDraft.bind(store),
		evidenceCacheEnabled: store.evidenceCacheEnabled.bind(store), setEvidenceCacheEnabled: store.setEvidenceCacheEnabled.bind(store),
		cacheDeleted: store.cacheDeleted.bind(store), readEvidence: store.readEvidence.bind(store),
		async onDelete(convId: string, messageId: string, original?: Parameters<typeof store.cacheDeleted>[1]) {
			if (original) await store.cacheDeleted(messageId, original);
			await search.tombstone(convId, messageId);
		},
	};
}

export type Operations = ReturnType<typeof operations>;
export type Method = keyof Operations;
export type Args<K extends Method> = Parameters<Operations[K]>;
export type Result<K extends Method> = Awaited<ReturnType<Operations[K]>>;

interface AgentEnvelope { convId: string; epoch: number; envelope: string }
export interface DelegationInput { grant: AgentGrant; delegCert: string; envelopes: AgentEnvelope[]; agentProof: string }

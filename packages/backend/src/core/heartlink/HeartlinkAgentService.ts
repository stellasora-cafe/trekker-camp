/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { computeDmConvId, hashStructure, hybridVerify, randomBytes, sameCbor, sha384, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { DataSource, In, IsNull, LessThan, Not } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { HeartlinkAgentChallenge } from '@/models/HeartlinkAgentChallenge.js';
import { HeartlinkAgentDelegation, HeartlinkConversation, HeartlinkConversationEpoch, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkKtLog, MiAccessToken, MiChatMessage } from '@/models/_.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { ChatService } from '@/core/ChatService.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { activeGrant, agentRead, agentWrite, appliesToDm, checkAgentScope, isAgent, readCertificate, requestDigest } from './agent-access.js';
import { freezeDelegation, withGrantLocks } from './agent-cutoff.js';
import { appendDirectoryEvent } from './directory-log.js';
import { fullDevice } from './case-evidence.js';
import { binary, check, lockUsers, pack, pair, tuple, unpack } from './protocol.js';

type GrantEnvelope = { convId: string; epoch: number; envelope: string };
type Management = { delegationId: string; opId: string; expectedSecurityRev: number; expectedDirectoryRev: number; directorySignature: string;
	deviceId: string; signature: string };
export type AgentIssue = Management & { delegCert: string; agentProof: string; envelopes?: GrantEnvelope[]; peers?: { userId: string; salt: string }[] };
type Renew = Omit<AgentIssue, 'agentProof'> & { expectedSerial: number };
type GrantInput = { delegationId: string; expectedSerial: number; deviceId: string; signature: string } & GrantEnvelope;

@Injectable()
export class HeartlinkAgentService {
	constructor(@Inject(DI.db) private db: DataSource, private keys: HeartlinkKeyService, private events: GlobalEventService, private chat: ChatService) {}

	public async challenge(tokenBindingId: string) {
		check(/^[a-zA-Z0-9_-]{16,32}$/.test(tokenBindingId));
		const now = new Date();
		const nonce = toBase64Url(randomBytes(32));
		const expiresAt = new Date(now.getTime() + 60000);
		await this.db.manager.delete(HeartlinkAgentChallenge, { expiresAt: LessThan(now) });
		const [perBinding, total] = await Promise.all([
			this.db.manager.countBy(HeartlinkAgentChallenge, { tokenBindingId }),
			this.db.manager.count(HeartlinkAgentChallenge),
		]);
		check(perBinding < 5 && total < 5000, 'limited');
		await this.db.manager.insert(HeartlinkAgentChallenge, { nonce, tokenBindingId, expiresAt });
		return { nonce, tokenBindingId, expiresAt: expiresAt.getTime() };
	}

	private async consume(tx: EntityManager, tokenId: string, method: string, path: string, body: Cbor, proof: string, cert: string) {
		const [nonce, sig] = tuple(unpack(proof), 2);
		check(typeof nonce === 'string', 'scope');
		const c = await tx.findOne(HeartlinkAgentChallenge, { where: { nonce, tokenBindingId: tokenId }, lock: { mode: 'pessimistic_write' } });
		check(c && c.expiresAt.getTime() > Date.now(), 'scope');
		const fields = tuple(tuple(unpack(cert), 2)[0], 16);
		check(hybridVerify(this.keys.origin, 'agent-pop', [nonce, method, path, body, tokenId, c.expiresAt.getTime()], pair(sig), pair(fields[6])), 'scope');
		await tx.delete(HeartlinkAgentChallenge, { nonce });
	}

	private async manage(tx: EntityManager, actor: string, op: string, input: Management, payload: Cbor) {
		const { device, identity } = await fullDevice(tx, actor, input.deviceId);
		check(identity.securityRev === input.expectedSecurityRev && identity.directoryRev === input.expectedDirectoryRev, 'conflict');
		check(hybridVerify(this.keys.origin, 'agent-management', [actor, op, input.delegationId, input.opId, input.expectedDirectoryRev, input.expectedSecurityRev, payload],
			pair(unpack(input.signature)), pair(unpack(device.signPk))), 'scope');
		return identity;
	}

	private async publish(tx: EntityManager, identity: HeartlinkIdentity, input: Management, binding: Cbor) {
		const last = await tx.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef });
		identity.directoryRev++; identity.securityRev++;
		await tx.update(HeartlinkAgentDelegation, { userId: identity.userId, identityGen: identity.identityGen,
			securityRev: input.expectedSecurityRev, revokedAt: IsNull() }, { securityRev: identity.securityRev });
		await appendDirectoryEvent(tx, this.keys, identity, last.entryHash, 'delegation', pack(binding), input.opId, input.directorySignature);
		await tx.save(identity);
	}

	private async putEnvelope(tx: EntityManager, actor: string, deviceId: string, grant: HeartlinkAgentDelegation, input: GrantEnvelope, sig: string) {
		const { convId, epoch } = input;
		const conv = await tx.findOne(HeartlinkConversation, { where: { convId }, lock: { mode: 'pessimistic_write' } });
		check(conv && !conv.roomId && (conv.userA === actor || conv.userB === actor) && (!conv.pendingRekey || grant.historyMode === 'include_authorized_history' && epoch < conv.currentEpoch), 'scope');
		checkAgentScope(grant, this.keys.origin, convId);
		const head = await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId, epoch });
		check(await tx.existsBy(HeartlinkKeyEnvelope, { convId, epoch, recipientKind: 'account', recipientId: actor }), 'scope');
		check(grant.historyMode === 'include_authorized_history' || head.stampBody && Number(tuple(unpack(head.stampBody), 17)[8]) >= grant.grantedAt.getTime(), 'scope');
		const envelope = unpack(input.envelope);
		const [kem, sealed] = tuple(envelope, 2);
		const [salt, tag, cipher] = tuple(sealed, 3);
		binary(salt, 16); binary(tag, 32); binary(cipher, 48);
		const key = { convId, epoch, recipientKind: 'agent', recipientId: grant.delegationId, keyGen: grant.identityGen, purpose: 'epoch-key', grantId: grant.delegationId };
		const exists = await tx.findOneBy(HeartlinkKeyEnvelope, key);
		if (exists) { check(exists.sealedKey === pack(sealed) && exists.kemCt === toBase64Url(binary(kem, 1120)), 'conflict'); return exists; }
		const fields = tuple(tuple(unpack(grant.cert), 2)[0], 16);
		const row = ['agent', grant.delegationId, grant.identityGen, hashStructure(envelope)];
		const record = tx.create(HeartlinkKeyEnvelope, { ...key, issuerDeviceId: deviceId, recipientKeyHash: toBase64Url(sha384(binary(fields[7], 1216))),
			kemCt: toBase64Url(binary(kem, 1120)), sealedKey: pack(sealed), grantSig: sig, proof: pack(['envelopes', 1, 0, row, []]) });
		return tx.save(record);
	}

	public async grant(actor: string, input: GrantInput) {
		return withGrantLocks(this.db, actor, async tx => {
			const grant = await tx.findOne(HeartlinkAgentDelegation, { where: { delegationId: input.delegationId, userId: actor }, lock: { mode: 'pessimistic_write' } });
			check(grant, 'scope');
			await activeGrant(tx, this.keys.origin, actor, grant.tokenBindingId);
			check(grant.serial === input.expectedSerial, 'conflict');
			const { device } = await fullDevice(tx, actor, input.deviceId);
			check(hybridVerify(this.keys.origin, 'agent-grant', [actor, grant.delegationId, grant.serial, input.convId, input.epoch, hashStructure(unpack(input.envelope))],
				pair(unpack(input.signature)), pair(unpack(device.signPk))), 'scope');
			return this.putEnvelope(tx, actor, device.deviceId, grant, input, input.signature);
		});
	}

	public async change(actor: string, input: AgentIssue | Renew, renew: boolean, existing?: EntityManager) {
		const change = async (tx: EntityManager) => {
			const old = await tx.findOne(HeartlinkAgentDelegation, { where: { delegationId: input.delegationId, userId: actor }, lock: { mode: 'pessimistic_write' } });
			if (old?.revokedAt || old && !old.autoRenew) check(false, 'revoked');
			const envelopes = input.envelopes ?? [];
			const payload = [input.delegCert, envelopes.map(e => [e.convId, e.epoch, e.envelope])];
			if (renew && old && 'expectedSerial' in input && old.serial === input.expectedSerial + 1 && old.cert === input.delegCert) {
				const prior = await tx.findOneBy(HeartlinkKtLog, { userId: actor, opId: input.opId });
				check(prior?.requestHash === toBase64Url(hashStructure(pack(payload))), 'conflict');
				return { delegationId: old.delegationId, serial: old.serial, expiresAt: old.expiresAt.getTime(), scope: old.scopeKind, securityRev: old.securityRev };
			}
			const identity = await this.manage(tx, actor, renew ? 'renew' : 'issue', input, payload);
			const peers = input.peers?.map(p => [p.userId, p.salt] as [string, string]) ?? (old?.scopeKind === 'allowlist_peers' ? old.scopeValues as [string, string][] : []);
			const next = readCertificate(this.keys.origin, identity, input.delegCert, peers);
			check(next.delegationId === input.delegationId);
			const token = await tx.findOne(MiAccessToken, { where: { id: next.tokenBindingId, userId: actor }, lock: { mode: 'pessimistic_write' } });
			check(token && token.permission.includes(agentRead) && token.permission.every(p => p === agentRead || p === agentWrite) &&
				(next.mode === 'read_only' || token.permission.includes(agentWrite)), 'scope');
			let grant: HeartlinkAgentDelegation;
			let handle: string | undefined;
			if (renew) {
				check(old && old.identityGen === identity.identityGen && old.securityRev === identity.securityRev, 'revoked');
				check('expectedSerial' in input && old.serial === input.expectedSerial && next.serial === old.serial + 1, 'conflict');
				const previous = tuple(tuple(unpack(old.cert), 2)[0], 16);
				const replacement = tuple(tuple(unpack(next.cert), 2)[0], 16);
				check(sameCbor(previous.slice(0, 13), replacement.slice(0, 13)) && next.notBefore > old.notBefore, 'scope');
				if (old.expiresAt.getTime() <= Date.now()) await freezeDelegation(tx, old, false);
				grant = Object.assign(old, next, { lastRenewedAt: next.notBefore });
			} else {
				check(!old && next.serial === 1 && 'agentProof' in input && !await tx.existsBy(HeartlinkDevice, { deviceId: next.agentDeviceId }), 'conflict');
				await this.consume(tx, token.id, 'POST', 'heartlink/agents/issue', hashStructure(payload), input.agentProof, input.delegCert);
				handle = toBase64Url(hashStructure(['agent-refresh', token.token, next.delegationId]));
				grant = tx.create(HeartlinkAgentDelegation, { ...next, grantedAt: next.notBefore, lastRenewedAt: next.notBefore, leaseSeconds: 604800, autoRenew: true, cutoffs: {},
					securityRev: identity.securityRev, tokenExpiresAt: next.expiresAt, refreshHash: toBase64Url(hashStructure(handle)) });
			}
			await tx.save(grant);
			for (const e of [...envelopes].sort((a, b) => a.convId.localeCompare(b.convId))) await this.putEnvelope(tx, actor, input.deviceId, grant, e, input.signature);
			const conversations = await tx.find(HeartlinkConversation, { where: [{ userA: actor }, { userB: actor }], order: { convId: 'ASC' } });
			for (const conv of conversations) {
				if (!conv.pendingRekey && appliesToDm(grant, this.keys.origin, conv.convId)) {
					await tx.update(HeartlinkConversation, conv.convId, { pendingRekey: true, accessRev: conv.accessRev + 1 });
				}
			}
			await this.publish(tx, identity, input, payload);
			return { delegationId: grant.delegationId, serial: grant.serial, expiresAt: grant.expiresAt.getTime(), refreshHandle: handle, scope: grant.scopeKind, securityRev: identity.securityRev };
		};
		return existing ? change(existing) : withGrantLocks(this.db, actor, change);
	}

	public async consent(actor: string, permissions: string[], request: AgentIssue, name: string | null, session: string | null) {
		check(permissions.includes(agentRead) && permissions.every(p => p === agentRead || p === agentWrite), 'scope');
		const binding = tuple(tuple(unpack(request.delegCert), 2)[0], 16)[8];
		check(typeof binding === 'string' && /^[a-zA-Z0-9_-]{16,32}$/.test(binding));
		return withGrantLocks(this.db, actor, async tx => {
			const token = toBase64Url(randomBytes(48));
			await tx.insert(MiAccessToken, { id: binding, token, hash: token, userId: actor, lastUsedAt: new Date(), permission: permissions, name, session });
			const issued = await this.change(actor, request, false, tx);
			return { tokenBindingId: binding, token, refreshHandle: issued.refreshHandle!, expiresAt: issued.expiresAt };
		});
	}

	public async refresh(tokenBindingId: string, handle: string, proof: string) {
		return this.db.transaction(async tx => {
			const lookup = await tx.findOneBy(HeartlinkAgentDelegation, { tokenBindingId });
			check(lookup && lookup.refreshHash === toBase64Url(hashStructure(handle)), 'scope');
			await lockUsers(tx, [lookup.userId]);
			const grant = await activeGrant(tx, this.keys.origin, lookup.userId, tokenBindingId);
			check(grant.refreshHash === toBase64Url(hashStructure(handle)), 'scope');
			await this.consume(tx, tokenBindingId, 'POST', 'heartlink/agents/token-refresh', hashStructure(handle), proof, grant.cert);
			const accessToken = toBase64Url(randomBytes(48));
			const refreshHandle = toBase64Url(randomBytes(32));
			await tx.update(MiAccessToken, tokenBindingId, { token: accessToken, hash: accessToken });
			await tx.update(HeartlinkAgentDelegation, grant.delegationId, { tokenExpiresAt: grant.expiresAt, refreshHash: toBase64Url(hashStructure(refreshHandle)) });
			return { accessToken, refreshHandle, expiresAt: grant.expiresAt.getTime(), serial: grant.serial };
		});
	}

	public async list(userId: string) {
		const identity = await this.db.manager.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
		if (!identity) return [];
		const head = await this.db.manager.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef });
		const snapshot = head.grantSnapshot ? unpack(head.grantSnapshot) : [];
		check(Array.isArray(snapshot));
		const committed = new Set(snapshot.map(row => Array.isArray(row) ? row[0] : null));
		const grants = await this.db.manager.findBy(HeartlinkAgentDelegation, { userId });
		return grants.map(({ delegationId, agentDeviceId, tokenBindingId, mode, scopeKind, scopeValues, historyMode, identityGen, securityRev,
			serial, cert, expiresAt, autoRenew, leaseSeconds, lastRenewedAt, revokedAt }) => ({ delegationId, agentDeviceId, tokenBindingId, mode, scopeKind, scopeValues: scopeValues as (string | [string, string])[],
			historyMode, identityGen, securityRev, serial, cert, expiresAt: expiresAt.getTime(), autoRenew, leaseSeconds, lastRenewedAt: lastRenewedAt.getTime(), revoked: Boolean(revokedAt), awaitingSignedRevocation: Boolean(revokedAt && committed.has(delegationId)),
			directoryRev: identity.directoryRev, currentSecurityRev: identity.securityRev, entryHash: head.entryHash, directoryEvent: head.event }));
	}

	public async revoke(actor: string, input: Management, cancelTokenId?: string) {
		const result = await withGrantLocks(this.db, actor, async tx => {
			const g = await tx.findOne(HeartlinkAgentDelegation, { where: { userId: actor, delegationId: input.delegationId }, lock: { mode: 'pessimistic_write' } });
			check(g, 'scope');
			if (cancelTokenId) {
				check(g.tokenBindingId === cancelTokenId, 'scope');
				await tx.delete(MiAccessToken, { id: cancelTokenId, userId: actor });
			}
			if (g.revokedAt) {
				// An OAuth-only cancellation has already removed access. A full device
				// can authorize publication of the remaining signed directory change.
				const identity = await tx.findOneByOrFail(HeartlinkIdentity, { userId: actor, status: 'active' });
				const last = await tx.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef });
				const grants = last.grantSnapshot ? unpack(last.grantSnapshot) : [];
				if (!Array.isArray(grants) || !grants.some(row => Array.isArray(row) && row[0] === g.delegationId)) return { delegationId: g.delegationId, cutoffs: g.cutoffs };
			}
			const identity = await this.manage(tx, actor, 'revoke', input, [g.serial]);
			const cutoffs = await freezeDelegation(tx, g, true);
			await this.publish(tx, identity, input, [input.opId, g.delegationId, 'revoke']);
			return { delegationId: g.delegationId, cutoffs };
		});
		this.events.publishMainStream(actor, 'heartlinkDelegationRevoked', { delegationId: input.delegationId });
		return result;
	}

	public async revokeToken(token: MiAccessToken, signed?: Management) {
		if (signed) { await this.revoke(token.userId, signed, token.id); return; }
		const target = await withGrantLocks(this.db, token.userId, async tx => {
			const g = await tx.findOne(HeartlinkAgentDelegation, { where: { tokenBindingId: token.id, userId: token.userId }, lock: { mode: 'pessimistic_write' } });
			if (g && !g.revokedAt) await freezeDelegation(tx, g, true);
			await tx.delete(MiAccessToken, { id: token.id, userId: token.userId });
			return g?.delegationId;
		});
		if (target) this.events.publishMainStream(token.userId, 'heartlinkDelegationRevoked', { delegationId: target });
	}

	public async expire() {
		const now = new Date();
		const expired = await this.db.manager.findBy(HeartlinkAgentDelegation, { revokedAt: IsNull(), expiresAt: LessThan(now), tokenExpiresAt: Not(IsNull()) });
		for (const candidate of expired) {
			await withGrantLocks(this.db, candidate.userId, async tx => {
				const g = await tx.findOne(HeartlinkAgentDelegation, { where: { delegationId: candidate.delegationId }, lock: { mode: 'pessimistic_write' } });
				if (!g || g.revokedAt || g.expiresAt > now || !g.tokenExpiresAt) return;
				await freezeDelegation(tx, g, false);
				await tx.update(HeartlinkAgentDelegation, g.delegationId, { tokenExpiresAt: null });
			});
		}
	}

	public async authorize(token: MiAccessToken, method: string, path: string, params: Record<string, unknown>) {
		const read = ['chat/messages/user-timeline', 'heartlink/envelopes/list', 'heartlink/epochs/get', 'heartlink/sync', 'heartlink/files/download', 'heartlink/files/get', 'streaming'];
		check(path === 'chat/messages/create-to-user' || read.includes(path), 'scope');
		check(typeof params.agentProof === 'string', 'scope');
		const proof = params.agentProof;
		return this.db.transaction(async tx => {
			await lockUsers(tx, [token.userId]);
			const g = await activeGrant(tx, this.keys.origin, token.userId, token.id, token.token);
			const write = path === 'chat/messages/create-to-user';
			check(token.permission.includes(write ? agentWrite : agentRead), 'scope');
			const peer = path === 'chat/messages/user-timeline' ? params.userId : write ? params.toUserId : undefined;
			const convId = typeof peer === 'string' ? toBase64Url(computeDmConvId(this.keys.origin, token.userId, peer)) : params.convId;
			check(typeof convId === 'string' && !params.reportId && !params.roomId, 'scope');
			const conv = await tx.findOneBy(HeartlinkConversation, { convId });
			if (conv) check(!conv.roomId && (conv.userA === g.userId || conv.userB === g.userId), 'scope');
			else check(write && params.initialCommit, 'scope');
			checkAgentScope(g, this.keys.origin, convId, write);
			await this.consume(tx, token.id, method, path, requestDigest(params), proof, g.cert);
			return { grant: g, convId };
		});
	}

	public async streamAccess(token: MiAccessToken, convId: string, messageId?: string) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const g = await activeGrant(tx, this.keys.origin, token.userId, token.id, token.token);
			checkAgentScope(g, this.keys.origin, convId);
			if (!messageId) return true;
			const msg = await tx.findOneBy(MiChatMessage, { id: messageId, convId, encryptionVersion: 1 });
			return Boolean(msg?.wire && await tx.existsBy(HeartlinkKeyEnvelope, { convId, epoch: msg.epoch!, recipientKind: 'agent', recipientId: g.delegationId }));
		});
	}

	public async streamPeer(token: MiAccessToken, convId: string) {
		const conv = await this.db.manager.findOneBy(HeartlinkConversation, { convId });
		check(conv && !conv.roomId && (conv.userA === token.userId || conv.userB === token.userId), 'scope');
		return (conv.userA === token.userId ? conv.userB : conv.userA)!;
	}

	public async history(token: MiAccessToken, peer: string, limit: number, sinceId?: string | null, untilId?: string | null) {
		await this.chat.checkChatAvailability(token.userId, 'read');
		const convId = toBase64Url(computeDmConvId(this.keys.origin, token.userId, peer));
		return this.db.transaction('REPEATABLE READ', async tx => {
			const g = await activeGrant(tx, this.keys.origin, token.userId, token.id, token.token);
			checkAgentScope(g, this.keys.origin, convId);
			const envelopes = await tx.findBy(HeartlinkKeyEnvelope, { convId, recipientKind: 'agent', recipientId: g.delegationId });
			const query = tx.createQueryBuilder(MiChatMessage, 'msg').where({ convId, encryptionVersion: 1, epoch: In(envelopes.map(e => e.epoch)) });
			if (sinceId) query.andWhere('msg.id > :sinceId', { sinceId });
			if (untilId) query.andWhere('msg.id < :untilId', { untilId });
			return query.orderBy('msg.id', 'DESC').take(limit).getMany();
		});
	}
}

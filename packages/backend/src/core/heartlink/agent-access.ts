/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computeDmConvId, fromBase64Url, hashStructure, hybridVerify, sameCbor, T, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import type { EntityManager } from 'typeorm';
import { HeartlinkAgentDelegation, HeartlinkIdentity, MiAccessToken, MiUser } from '@/models/_.js';
import { binary, check, integer, pair, tuple, unpack } from './protocol.js';

export const agentRead = 'heartlink:agent:read';
export const agentWrite = 'heartlink:agent:write';
export const isAgent = (token?: Pick<MiAccessToken, 'permission'> | null) => token?.permission.some(p => p === agentRead || p === agentWrite) ?? false;
export const lease = 7 * 86400000;

export function checkAgentScope(grant: HeartlinkAgentDelegation, origin: string, convId: string, write = false) {
	check(!write || grant.mode === 'read_write', 'scope');
	check(appliesToDm(grant, origin, convId), 'scope');
}

export function appliesToDm(grant: HeartlinkAgentDelegation, origin: string, convId: string) {
	const values = grant.scopeValues as (string | [string, string])[];
	return grant.scopeKind === 'all_dms' || (grant.scopeKind === 'single_conversation' && values.includes(convId)) ||
		(grant.scopeKind === 'allowlist_peers' && values.some(v => Array.isArray(v) &&
			toBase64Url(computeDmConvId(origin, grant.userId, v[0])) === convId));
}

export async function activeGrant(tx: EntityManager, origin: string, userId: string, tokenId: string, bearer?: string) {
	const grant = await tx.findOneBy(HeartlinkAgentDelegation, { userId, tokenBindingId: tokenId });
	check(grant && await tx.existsBy(MiUser, { id: userId, isSuspended: false }), 'scope');
	check(!grant.revokedAt && grant.autoRenew, 'revoked');
	const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
	check(identity && identity.identityGen === grant.identityGen && identity.securityRev === grant.securityRev, 'revoked');
	const token = await tx.findOneBy(MiAccessToken, { id: tokenId, userId });
	check(token && isAgent(token) && (!bearer || token.token === bearer), 'revoked');
	const [body, sig] = tuple(unpack(grant.cert), 2);
	check(hybridVerify(origin, 'delegation', body, pair(sig), pair(unpack(identity.ik))), 'revoked');
	const f = tuple(body, 16);
	check(f[0] === 1 && f[1] === origin && f[2] === userId && f[3] === identity.identityGen && f[4] === grant.delegationId &&
		f[5] === grant.agentDeviceId && f[8] === tokenId && f[9] === grant.mode && f[10] === grant.scopeKind &&
		f[12] === grant.historyMode && f[13] === grant.notBefore.getTime() && f[14] === grant.expiresAt.getTime() && f[15] === grant.serial, 'revoked');
	const committedScope = grant.scopeKind === 'allowlist_peers' ? T(origin, 'allow-peer', (grant.scopeValues as [string, string][]).map(([peer, salt]) => [peer, binary(fromBase64Url(salt), 32)])) : grant.scopeValues as Cbor;
	check(sameCbor(f[11], committedScope), 'revoked');
	check(grant.expiresAt.getTime() > Date.now() && grant.notBefore.getTime() <= Date.now() &&
		(!bearer || grant.tokenExpiresAt && grant.tokenExpiresAt.getTime() > Date.now()), 'expired');
	return grant;
}

export function readCertificate(origin: string, identity: HeartlinkIdentity, cert: string, peers: [string, string][]) {
	const [body, sig] = tuple(unpack(cert), 2);
	const [v, site, owner, gen, delegationId, deviceId, signing, kem, binding, mode, scope, values, history, start, end, serial] = tuple(body, 16);
	check(v === 1 && site === origin && owner === identity.userId && gen === identity.identityGen &&
		hybridVerify(origin, 'delegation', body, pair(sig), pair(unpack(identity.ik))), 'scope');
	for (const id of [delegationId, deviceId, binding]) check(typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
	check(typeof delegationId === 'string' && typeof deviceId === 'string' && typeof binding === 'string');
	check(mode === 'read_only' || mode === 'read_write');
	check(scope === 'single_conversation' || scope === 'allowlist_peers' || scope === 'all_dms');
	check(history === 'from_grant' || history === 'include_authorized_history');
	check(integer(start) <= Date.now() && Date.now() - integer(start) < 300000 && integer(end) === integer(start) + lease);
	const key = pair(signing); binary(key[0], 32); binary(key[1], 1952); binary(kem, 1216);
	let scopeValues: (string | [string, string])[] = [];
	if (scope === 'allowlist_peers') {
		check(peers.length > 0 && peers.length <= 256);
		check(sameCbor(values, T(origin, 'allow-peer', peers.map(([peer, salt]) => [peer, binary(fromBase64Url(salt), 32)]))));
		scopeValues = peers;
	} else if (scope === 'single_conversation') {
		const [id] = tuple(values, 1);
		check(typeof id === 'string' && fromBase64Url(id).length === 48); scopeValues = [id];
	} else check(Array.isArray(values) && values.length === 0);
	return { delegationId, agentDeviceId: deviceId, tokenBindingId: binding, mode, scopeKind: scope, scopeValues, historyMode: history,
		notBefore: new Date(integer(start)), expiresAt: new Date(integer(end)), serial: integer(serial), cert, identityGen: identity.identityGen, userId: identity.userId };
}

export function agentBody(value: unknown): Cbor {
	if (Array.isArray(value)) return value.map(agentBody);
	if (value && typeof value === 'object') return Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
		.map(([key, val]) => [key, agentBody(val)]);
	check(value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean');
	return value;
}

export function requestDigest(params: Record<string, unknown>) {
	const { i, agentProof, ...body } = params;
	return hashStructure(agentBody(body));
}

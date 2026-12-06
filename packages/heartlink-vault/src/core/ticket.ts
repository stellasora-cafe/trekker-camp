/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { hybridSign, hybridVerify, requireValid } from '@trekker-camp/heartlink-crypto';
import type { Cbor, HybridPair, NodeId } from '@trekker-camp/heartlink-crypto';
import { binary, id, integer, name, nodes, operations, pair, tuple } from './protocol.js';
import type { NodeConfig, Operation } from './protocol.js';
import type { Transaction } from './store.js';

export interface TicketClaims {
	origin: string;
	userId: string;
	op: Operation;
	nodeId: NodeId;
	jti: string;
	issuedAt: number;
	expiresAt: number;
}
export function signVaultTicket(claims: TicketClaims, secret: HybridPair) {
	const { origin, userId, op, nodeId, jti, issuedAt, expiresAt } = claims;
	requireValid(nodes.includes(nodeId));
	const body = [origin, userId, op, nodeId, jti, issuedAt, expiresAt] as const;
	return [body, hybridSign(origin, 'vault-ticket', body, secret)] as const;
}
export function newTicketClaims(origin: string, userId: string, op: Operation, nodeId: NodeId, now = Date.now()): TicketClaims {
	return { origin, userId, op, nodeId, jti: id(), issuedAt: now, expiresAt: now + 60000 };
}
type TicketTarget = Pick<TicketClaims, 'origin' | 'userId' | 'op' | 'nodeId'>;

const clockSkewMs = 10000;

export function authenticateTicket(ticket: Cbor, expected: TicketTarget, key: HybridPair, now: number) {
	const [body, signature] = tuple(ticket, 2);
	const [origin, user, op, node, jti, start, end] = tuple(body, 7);
	requireValid(origin === expected.origin && user === expected.userId && op === expected.op && operations.includes(expected.op));
	requireValid(nodes.includes(expected.nodeId) && node === expected.nodeId);
	requireValid(integer(start) <= now + clockSkewMs && integer(end) > now && Number(end) - Number(start) <= 60000);
	requireValid(hybridVerify(origin, 'vault-ticket', body, pair(signature), key));
	return { jti: name(jti), issuedAt: integer(start), expiresAt: integer(end) };
}

export async function verifyVaultTicket(ticket: Cbor, expected: TicketTarget, key: HybridPair, tx: Transaction, clock = Date.now) {
	const { jti, issuedAt, expiresAt } = authenticateTicket(ticket, expected, key, clock());
	requireValid(!await tx.get('ticket', jti), 'Ticket already consumed');
	const now = clock();
	requireValid(issuedAt <= now + clockSkewMs && now < expiresAt);
	tx.put('ticket', jti, expiresAt, expiresAt);
}

export function parseHello(cfg: Pick<NodeConfig, 'providerId' | 'profileId' | 'nodeId'>, user: string, input: Cbor) {
	const [action, ticket, hello] = tuple(input, 3);
	const op = action as Operation;
	requireValid(operations.includes(op) && op !== 'confirm');
	const [owner, node, nonce, provider, profile] = tuple(hello, 5);
	requireValid(owner === user && node === cfg.nodeId && provider === cfg.providerId && profile === cfg.profileId);
	return { op, ticket, hello: [user, node, binary(nonce, 32), provider, profile] as const };
}

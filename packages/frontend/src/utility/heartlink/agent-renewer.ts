/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { HybridPair } from '@trekker-camp/heartlink-crypto';

export const day = 86400000;
export interface AgentGrant {
	delegationId: string;
	agentDeviceId: string;
	signingPk: HybridPair;
	kemPk: Uint8Array;
	tokenBindingId: string;
	mode: 'read_only' | 'read_write';
	scopeKind: 'all_dms' | 'allowlist_peers' | 'single_conversation';
	scopeValues: string[];
	peerSalts?: Record<string, Uint8Array>;
	historyMode: 'from_grant' | 'include_authorized_history';
	identityGen: number;
	securityRev: number;
	autoRenew: boolean;
	revoked: boolean;
	serial: number;
	lastRenewedAt: number;
	expiresAt: number;
}

export interface AgentEpoch {
	peerId: string;
	convId: string;
	epochHash: string;
	historical: boolean;
}

export interface AgentManifest {
	revision: number;
	identityGen: number;
	securityRev: number;
	grants: AgentGrant[];
	missingEnvelopes: Record<string, AgentEpoch[]>;
}

export function coversDm(grant: AgentGrant, dm: AgentEpoch) {
	if (dm.historical && grant.historyMode !== 'include_authorized_history') return false;
	switch (grant.scopeKind) {
		case 'all_dms': return true;
		case 'allowlist_peers': return grant.scopeValues.includes(dm.peerId);
		case 'single_conversation': return grant.scopeValues.length === 1 && grant.scopeValues[0] === dm.convId;
	}
}

export async function renewAgents(manifest: AgentManifest, submit: (grant: AgentGrant, renew: boolean, missing: AgentEpoch[], now: number) => Promise<void>, now = Date.now()) {
	for (const grant of manifest.grants) {
		if (grant.revoked || !grant.autoRenew || grant.identityGen !== manifest.identityGen || grant.securityRev !== manifest.securityRev) continue;
		const due = now - grant.lastRenewedAt >= day || grant.expiresAt - now <= 5 * day;
		const missing = (manifest.missingEnvelopes[grant.delegationId] ?? []).filter(dm => coversDm(grant, dm));
		if (!due && !missing.length) continue;
		try {
			await submit(grant, due, missing, now);
		} catch (error) {
			const code = (error as { code?: string }).code ?? (error as Error).message;
			if (!['HEARTLINK_CONFLICT', 'CAS_CONFLICT', 'DELEGATION_REVOKED', 'IDENTITY_CHANGED'].includes(code)) throw error;
		}
	}
}

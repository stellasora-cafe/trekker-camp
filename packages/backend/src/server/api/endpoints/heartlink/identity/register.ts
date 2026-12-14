/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { HeartlinkVaultService } from '@/core/heartlink/HeartlinkVaultService.js';
import { revisionResponse } from '@/core/heartlink/api-schemas.js';
import { check, errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 12 },
	errors,
	res: { ...revisionResponse, properties: { ...revisionResponse.properties, initialVault: { type: 'string', optional: true } } },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		expectedDirectoryRev: { type: 'integer', minimum: 0, maximum: 2147483647 },
		expectedSecurityRev: { type: 'integer', minimum: 0, maximum: 2147483647 },
		directorySignature: { type: 'string', maxLength: 65536 },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
		password: { type: 'string', minLength: 1, maxLength: 1024 },
		token: { type: 'string', minLength: 1, maxLength: 256 },
		opaqueAccountId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
		ik: { type: 'string', minLength: 1, maxLength: 65536 },
		inboxArchive: { type: 'string', maxLength: 65536 },
		archiveSignature: { type: 'string', maxLength: 65536 },
		inboxBundle: { type: 'string', minLength: 1, maxLength: 65536 },
		deviceCert: { type: 'string', minLength: 1, maxLength: 65536 },
		proofOfPossession: { type: 'string', minLength: 1, maxLength: 65536 },
		reset: { type: 'boolean' },
		initialVault: { type: 'string', minLength: 1, maxLength: 131072 },
	},
	required: ['directorySignature', 'expectedDirectoryRev', 'expectedSecurityRev', 'opId', 'inboxArchive', 'archiveSignature', 'opaqueAccountId', 'password', 'ik', 'inboxBundle', 'deviceCert', 'proofOfPossession', 'reset'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(identity: HeartlinkIdentityService, vault: HeartlinkVaultService) {
		super(meta, paramDef, async (ps, me) => {
			await identity.reauthenticate(me.id, ps.password, ps.token);
			check(!ps.initialVault || ps.reset || (ps.expectedDirectoryRev === 0 && ps.expectedSecurityRev === 0));
			const register = ps.initialVault ? vault.initialRegistration(me.id, ps.opId, ps.deviceCert, ps.initialVault) : null;
			const revision = await identity.change(me.id, ps, { kind: 'register', opaqueAccountId: ps.opaqueAccountId, ik: ps.ik, inboxBundle: ps.inboxBundle, inboxArchive: ps.inboxArchive, archiveSignature: ps.archiveSignature, deviceCert: ps.deviceCert, proofOfPossession: ps.proofOfPossession, reset: ps.reset }, register?.save);
			return register ? { ...revision, initialVault: await register.activate() } : revision;
		});
	}
}

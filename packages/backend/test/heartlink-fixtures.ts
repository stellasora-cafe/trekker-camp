/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, zeroHash } from '@/core/heartlink/protocol.js';
import type { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';

export async function enrollHeartlink(directory: HeartlinkIdentityService, origin: string, userId: string) {
	const ik = hl.generateHybridSignKeyPair();
	const dk = hl.generateHybridSignKeyPair();
	const inbox = hl.xwingKeyGen();
	const now = Date.now();
	const deviceId = 'desktop-' + userId;
	const fields = [userId, 1, deviceId, 'full', dk.publicKey, hl.xwingKeyGen().publicKey, now - 1000, now + 3600000, 1] as const;
	const cert = [fields, hl.hybridSign(origin, 'device', fields, ik.secretKey)] as const;
	const bundle = [userId, 1, 1, inbox.publicKey, now - 1000, now + 3600000, 1] as const;
	const opId = randomUUID();
	const opaque = hl.randomBytes(32);
	const signedBundle = [...bundle, hl.hybridSign(origin, 'inbox', bundle, ik.secretKey)];
	const archive = await hl.seal(hl.randomBytes(32), origin, ['inbox-archive', userId, 1, 1], inbox.secretKey);
	const value = [1, 1, hl.hashStructure(ik.publicKey), 1, hl.hashStructure(signedBundle), 1, hl.T(origin, 'device', [[deviceId, hl.hashStructure(cert), 'active']]),
		hl.T(origin, 'grant-access', []), new hl.SparseMerkleTree(origin, 'kt-conv').root];
	const ktFields = ['heartlink-directory-v1', 'register', opaque, 1, 1, zeroHash, hl.sha384(hl.domainEncode(origin, 'directory-value', [value]))];
	const request = { expectedDirectoryRev: 0, expectedSecurityRev: 0, opId, directorySignature: pack(hl.hybridSign(origin, 'kt-event', ktFields, ik.secretKey)) };
	const mutation = { kind: 'register' as const, reset: false, opaqueAccountId: hl.toBase64Url(opaque), inboxArchive: pack(archive),
		archiveSignature: pack(hl.hybridSign(origin, 'inbox-archive', [userId, 1, 1, hl.hashStructure(signedBundle), hl.hashStructure(archive)], ik.secretKey)), ik: pack(ik.publicKey),
		inboxBundle: pack([...bundle, hl.hybridSign(origin, 'inbox', bundle, ik.secretKey)]), deviceCert: pack(cert),
		proofOfPossession: pack(hl.hybridSign(origin, 'device-possession', [userId, 1, deviceId, opId, hl.hashStructure(cert)], dk.secretKey)) };
	await directory.change(userId, request, mutation);
	return { userId, ik, dk, inbox, deviceId, cert, opaque, signedBundle };
}

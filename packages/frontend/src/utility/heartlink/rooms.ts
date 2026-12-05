/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, unpack } from './account-keys.js';
import type { AccountKeys } from './account-keys.js';
import type { Conversations } from './conversations.js';

interface Invite {
	roomId: string; inviteId: string; invitee: hl.Contact; ownerIdentityGen: number; policyRev: number; expiry: number;
	metaRev: number | null; previewEnvelope: string | null;
}

export function roomOperations(account: AccountKeys, conversations: Conversations) {
	const { origin } = account;

	function inviteFields(invite: Invite, nonce: Uint8Array) {
		hl.requireValid(invite.expiry > Date.now() && (invite.metaRev === null) === (invite.previewEnvelope === null));
		hl.bytes(nonce, 16);
		return [invite.roomId, invite.inviteId, invite.invitee[0], invite.invitee[1], hl.hashStructure(invite.invitee[2]), invite.ownerIdentityGen,
			invite.policyRev, invite.expiry, nonce, invite.metaRev, invite.previewEnvelope ? hl.hashStructure(unpack(invite.previewEnvelope)) : null];
	}

	return {
		async signInvitation(invite: Invite) {
			const [root, , deviceId, , dk] = await account.keys();
			hl.requireValid(root[0] === invite.ownerIdentityGen);
			const fields = inviteFields(invite, hl.randomBytes(16));
			return pack([fields, deviceId, hl.hybridSign(origin, 'room-invite', fields, dk)]);
		},
		async verifyInvitation(invite: Invite, record: string, owner: hl.HybridPair) {
			const [root] = await account.keys();
			const [fields, , sig] = unpack(record) as readonly [readonly hl.Cbor[], string, hl.HybridPair];
			hl.requireValid(hl.sameCbor(invite.invitee, [account.userId, root[0], root[2]]) && hl.sameCbor(fields, inviteFields(invite, fields[8] as Uint8Array)) && hl.hybridVerify(origin, 'room-invite', fields, sig, owner));
			return true;
		},
		async encryptRoomMetadata(roomId: string, epochHash: string, metaRev: number, name: string, description: string) {
			const { key, header } = await conversations.roomKey(roomId, epochHash);
			const [, , deviceId, , dk] = await account.keys();
			const salt = hl.randomBytes(32);
			const body = [name, description];
			const inner = hl.hybridSign(origin, 'room-meta-content', [roomId, metaRev, hl.hashStructure(body), salt], dk);
			const ctx = [roomId, header[1]];
			const cipher = await hl.seal(hl.hkdfSha256(key, origin, 'room-meta', ctx), origin, ctx, hl.encodeCbor([body, salt, inner]));
			const fields = [roomId, metaRev, header[1], hl.hashStructure(cipher)];
			return { cipher: pack(cipher), record: pack([fields, deviceId, hl.hybridSign(origin, 'room-meta', fields, dk)]) };
		},
		async decryptRoomMetadata(roomId: string, epochHash: string, metaRev: number, cipher: string, record: string, signer: hl.HybridPair, owner: hl.HybridPair) {
			const { key, header } = await conversations.roomKey(roomId, epochHash);
			const sealed = unpack(cipher) as hl.Sealed;
			const [fields, , sig] = unpack(record) as readonly [hl.Cbor, string, hl.HybridPair];
			hl.requireValid(hl.sameCbor(fields, [roomId, metaRev, header[1], hl.hashStructure(sealed)]) && hl.hybridVerify(origin, 'room-meta', fields, sig, signer));
			const ctx = [roomId, header[1]];
			const [body, salt, inner] = hl.decodeCbor(await hl.open(hl.hkdfSha256(key, origin, 'room-meta', ctx), origin, ctx, sealed)) as readonly [readonly [string, string], Uint8Array, hl.HybridPair];
			hl.requireValid(hl.hybridVerify(origin, 'room-meta-content', [roomId, metaRev, hl.hashStructure(body), salt], inner, owner));
			return { name: body[0], description: body[1] };
		},
	};
}

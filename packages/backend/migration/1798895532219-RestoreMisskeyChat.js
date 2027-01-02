/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { HeartlinkPqcE2ee1796475006334 } from './1796475006334-HeartlinkPqcE2ee.js';
import { HeartlinkRoomsAndFiles1796475006335 } from './1796475006335-HeartlinkRoomsAndFiles.js';
import { HeartlinkCasesAndDelegations1796475006336 } from './1796475006336-HeartlinkCasesAndDelegations.js';
import { HeartlinkAbuseIndexes1796546469260 } from './1796546469260-HeartlinkAbuseIndexes.js';

export class RestoreMisskeyChat1798895532219 {
	name = 'RestoreMisskeyChat1798895532219';

	async up(queryRunner) {
		// Encrypted rooms have no plaintext name. Memberships, invitations and messages cascade.
		await queryRunner.query('DELETE FROM chat_room WHERE "protocolVersion" <> 0');

		// Requests and managed room messages used version zero. Even file-only room
		// messages marked the sender as read, whereas Misskey initializes reads to [].
		await queryRunner.query(`DELETE FROM chat_message
			WHERE "encryptionVersion" <> 0 OR kind = 'request'
				OR ("toRoomId" IS NOT NULL AND (text LIKE 'hl-srv-v1:%' OR "fromUserId" = ANY(reads)))`);

		// Only remove approvals made for discarded conversations with no remaining history.
		await queryRunner.query(`DELETE FROM chat_approval a USING heartlink_conversation c
			WHERE ((c."userA" = a."userId" AND c."userB" = a."otherId")
				OR (c."userB" = a."userId" AND c."userA" = a."otherId"))
			AND NOT EXISTS (SELECT 1 FROM chat_message m
				WHERE (m."fromUserId" = a."userId" AND m."toUserId" = a."otherId")
					OR (m."fromUserId" = a."otherId" AND m."toUserId" = a."userId"))`);
		await queryRunner.query(`DELETE FROM access_token
			WHERE permission && ARRAY['heartlink:agent:read', 'heartlink:agent:write']::varchar[]`);

		await queryRunner.query(`DROP TABLE
			heartlink_agent_challenge, heartlink_agent_delegation, heartlink_room_control,
			heartlink_case_part, heartlink_case_hold, heartlink_abuse_submission,
			heartlink_abuse_evidence, heartlink_abuse_appeal, heartlink_abuse_case,
			heartlink_blob, heartlink_delivery_outbox, heartlink_spent_send, heartlink_pruned_slot,
			heartlink_sync_slot, heartlink_kt_node, heartlink_kt_head, heartlink_kt_log,
			heartlink_message_tombstone, heartlink_key_envelope, heartlink_conversation_epoch,
			heartlink_conversation, heartlink_vault_blob, heartlink_device, heartlink_identity`);
		await queryRunner.query(`ALTER TABLE chat_room_invitation
			DROP COLUMN nonce, DROP COLUMN "expiresAt", DROP COLUMN "signedInvite",
			DROP COLUMN "inviteeIdentityGen", DROP COLUMN "previewMetaRev",
			DROP COLUMN "previewCipherHash", DROP COLUMN "previewEnvelope", DROP COLUMN "consumedAt"`);
		await queryRunner.query('ALTER TABLE chat_room_membership DROP COLUMN "joinedEpoch", DROP COLUMN "historyFloor"');
		await queryRunner.query(`ALTER TABLE chat_room
			DROP COLUMN "protocolVersion", DROP COLUMN "currentEpoch", DROP COLUMN "rosterRev",
			DROP COLUMN "historyVisibleToNewMembers", DROP COLUMN "metaRev", DROP COLUMN "metadataCiphertext",
			DROP COLUMN "terminatedAt", DROP COLUMN "terminationRecord", DROP COLUMN "terminationStamp",
			DROP COLUMN "policyRev", DROP COLUMN "metadataRecord", DROP COLUMN "policyRecord"`);
		await queryRunner.query(`ALTER TABLE chat_message
			DROP COLUMN "encryptionVersion", DROP COLUMN "convId", DROP COLUMN epoch,
			DROP COLUMN "convSeq", DROP COLUMN "serverCreatedAt", DROP COLUMN "senderDeviceId",
			DROP COLUMN "delegationId", DROP COLUMN "clientMsgId", DROP COLUMN "senderCounter",
			DROP COLUMN wire, DROP COLUMN "wireHash", DROP COLUMN "frankingTag", DROP COLUMN "stampBody",
			DROP COLUMN "serverStamp", DROP COLUMN kind, DROP COLUMN "targetId", DROP COLUMN "reactionOpRef"`);
	}

	async down(queryRunner) {
		// Restore the schema only. Discarded history and keys require a pre-upgrade backup.
		await new HeartlinkPqcE2ee1796475006334().up(queryRunner);
		await new HeartlinkRoomsAndFiles1796475006335().up(queryRunner);
		await new HeartlinkCasesAndDelegations1796475006336().up(queryRunner);
		await new HeartlinkAbuseIndexes1796546469260().up(queryRunner);
	}
}

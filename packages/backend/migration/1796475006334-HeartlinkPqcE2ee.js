/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class HeartlinkPqcE2ee1796475006334 {
	name = 'HeartlinkPqcE2ee1796475006334';

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "chat_message"
			ADD COLUMN "encryptionVersion" smallint NOT NULL DEFAULT 0,
			ADD COLUMN "convId" text,
			ADD COLUMN "epoch" integer,
			ADD COLUMN "convSeq" bigint,
			ADD COLUMN "serverCreatedAt" bigint,
			ADD COLUMN "senderDeviceId" text,
			ADD COLUMN "delegationId" text,
			ADD COLUMN "clientMsgId" text,
			ADD COLUMN "senderCounter" bigint,
			ADD COLUMN "wire" text,
			ADD COLUMN "wireHash" text,
			ADD COLUMN "frankingTag" text,
			ADD COLUMN "stampBody" text,
			ADD COLUMN "serverStamp" text,
			ADD COLUMN "kind" text,
			ADD COLUMN "targetId" text,
			ADD COLUMN "reactionOpRef" text`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_chat_message_conv_id_conv_seq" ON "chat_message" ("convId", "convSeq") WHERE ("encryptionVersion" = 1)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_chat_message_conv_id_epoch_sender_device_id_sender_counter" ON "chat_message" ("convId", "epoch", "senderDeviceId", "senderCounter") WHERE ("encryptionVersion" = 1)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_chat_message_conv_id_sender_device_id_client_msg_id" ON "chat_message" ("convId", "senderDeviceId", "clientMsgId") WHERE ("encryptionVersion" = 1)`);
		await queryRunner.query(`ALTER TABLE "chat_room"
			ADD COLUMN "protocolVersion" smallint NOT NULL DEFAULT 0,
			ADD COLUMN "currentEpoch" integer NOT NULL DEFAULT 0,
			ADD COLUMN "rosterRev" integer NOT NULL DEFAULT 0,
			ADD COLUMN "historyVisibleToNewMembers" boolean NOT NULL DEFAULT true,
			ADD COLUMN "metaRev" integer NOT NULL DEFAULT 0,
			ADD COLUMN "metadataCiphertext" text,
			ADD COLUMN "terminatedAt" timestamptz,
			ADD COLUMN "terminationRecord" text,
			ADD COLUMN "terminationStamp" text`);
		await queryRunner.query(`ALTER TABLE "chat_room_membership"
			ADD COLUMN "joinedEpoch" integer NOT NULL DEFAULT 0,
			ADD COLUMN "historyFloor" integer NOT NULL DEFAULT 1`);
		await queryRunner.query(`ALTER TABLE "chat_room_invitation"
			ADD COLUMN "nonce" text,
			ADD COLUMN "expiresAt" timestamptz,
			ADD COLUMN "signedInvite" text,
			ADD COLUMN "inviteeIdentityGen" integer,
			ADD COLUMN "previewMetaRev" integer,
			ADD COLUMN "previewCipherHash" text,
			ADD COLUMN "previewEnvelope" text,
			ADD COLUMN "consumedAt" timestamptz`);
		await queryRunner.query(`CREATE TABLE "heartlink_identity" (
			"opaqueAccountId" text NOT NULL,
			"userId" text NOT NULL,
			"identityGen" integer NOT NULL,
			"ik" text NOT NULL,
			"inboxGen" integer NOT NULL,
			"inboxBundle" text NOT NULL,
			"directoryRev" integer NOT NULL,
			"securityRev" integer NOT NULL,
			"ktRef" text NOT NULL,
			"status" text NOT NULL,
			CONSTRAINT "pk_heartlink_identity" PRIMARY KEY ("userId", "identityGen")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_identity_user_id" ON "heartlink_identity" ("userId") WHERE (status = 'active'::text)`);
		await queryRunner.query(`CREATE TABLE "heartlink_device" (
			"deviceId" text NOT NULL,
			"userId" text NOT NULL,
			"identityGen" integer NOT NULL,
			"kind" text NOT NULL,
			"signPk" text NOT NULL,
			"kemPk" text NOT NULL,
			"ownerCert" text NOT NULL,
			"delegationId" text,
			"createdAt" timestamptz NOT NULL,
			"revokedAt" timestamptz,
			"sessionBinding" text,
			CONSTRAINT "pk_heartlink_device" PRIMARY KEY ("deviceId")
		)`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_device_user_id_identity_gen" ON "heartlink_device" ("userId", "identityGen")`);
		await queryRunner.query(`CREATE TABLE "heartlink_vault_blob" (
			"userId" text NOT NULL,
			"kind" text NOT NULL,
			"objectId" text NOT NULL,
			"revision" integer NOT NULL,
			"providerId" text NOT NULL,
			"keyGen" integer NOT NULL,
			"prevHash" text NOT NULL,
			"ciphertext" text NOT NULL,
			"writerSig" text NOT NULL,
			"opId" text NOT NULL,
			"headHash" text NOT NULL,
			CONSTRAINT "pk_heartlink_vault_blob" PRIMARY KEY ("userId", "kind", "objectId", "revision")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_vault_blob_user_id_op_id" ON "heartlink_vault_blob" ("userId", "opId")`);
		await queryRunner.query(`CREATE TABLE "heartlink_conversation" (
			"convId" text NOT NULL,
			"userA" text,
			"userB" text,
			"roomId" text,
			"minVersion" integer NOT NULL DEFAULT 1,
			"headHash" text NOT NULL,
			"currentEpoch" integer NOT NULL,
			"accessRev" integer NOT NULL,
			"nextConvSeq" bigint NOT NULL DEFAULT 1,
			"lastReceiptHash" text NOT NULL,
			"lastCreatedAt" bigint NOT NULL DEFAULT 0,
			"pendingRekey" boolean NOT NULL DEFAULT false,
			CONSTRAINT "pk_heartlink_conversation" PRIMARY KEY ("convId")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_conversation_user_a_user_b" ON "heartlink_conversation" ("userA", "userB")`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_conversation_room_id" ON "heartlink_conversation" ("roomId")`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_conversation_user_b" ON "heartlink_conversation" ("userB")`);
		await queryRunner.query(`CREATE TABLE "heartlink_conversation_epoch" (
			"actorId" text NOT NULL,
			"opId" text NOT NULL,
			"requestHash" text NOT NULL,
			"convId" text NOT NULL,
			"epoch" integer NOT NULL,
			"parentHash" text NOT NULL,
			"commitHash" text NOT NULL,
			"manifest" text NOT NULL,
			"signatures" text NOT NULL,
			"membershipAuth" text NOT NULL,
			"directoryRev" jsonb NOT NULL,
			"accessHash" text NOT NULL,
			"envelopeRoot" text NOT NULL,
			"convSeq" bigint NOT NULL,
			"stampBody" text,
			"serverStamp" text,
			CONSTRAINT "pk_heartlink_conversation_epoch" PRIMARY KEY ("convId", "epoch")
		)`);
		await queryRunner.query(`CREATE TABLE "heartlink_key_envelope" (
			"convId" text NOT NULL,
			"epoch" integer NOT NULL,
			"recipientKind" text NOT NULL,
			"recipientId" text NOT NULL,
			"keyGen" integer NOT NULL,
			"purpose" text NOT NULL,
			"grantId" text NOT NULL,
			"issuerDeviceId" text NOT NULL,
			"recipientKeyHash" text NOT NULL,
			"kemCt" text NOT NULL,
			"sealedKey" text NOT NULL,
			"proof" text NOT NULL,
			"grantSig" text NOT NULL,
			CONSTRAINT "pk_heartlink_key_envelope" PRIMARY KEY ("convId", "epoch", "recipientKind", "recipientId", "keyGen", "purpose", "grantId")
		)`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_key_envelope_recipient_id" ON "heartlink_key_envelope" ("recipientId")`);
		await queryRunner.query(`CREATE TABLE "heartlink_message_tombstone" (
			"messageId" text NOT NULL,
			"convId" text NOT NULL,
			"convSeq" bigint NOT NULL,
			"fromUserId" text NOT NULL,
			"serverCreatedAt" bigint NOT NULL,
			"deletedAt" bigint NOT NULL,
			"wireHash" text NOT NULL,
			"frankingTag" text NOT NULL,
			"stampBody" text NOT NULL,
			"serverStamp" text NOT NULL,
			"deleteEventId" text NOT NULL,
			CONSTRAINT "pk_heartlink_message_tombstone" PRIMARY KEY ("messageId")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_message_tombstone_conv_id_conv_seq" ON "heartlink_message_tombstone" ("convId", "convSeq")`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_message_tombstone_deleted_at" ON "heartlink_message_tombstone" ("deletedAt")`);
		await queryRunner.query(`CREATE TABLE "heartlink_kt_log" (
			"snapshot" text NOT NULL,
			"entryHash" text NOT NULL,
			"opId" text NOT NULL,
			"requestHash" text NOT NULL,
			"securityRev" integer NOT NULL,
			"leafIndex" bigint NOT NULL,
			"userId" text NOT NULL,
			"directoryRev" integer NOT NULL,
			"leafHash" text NOT NULL,
			"event" text NOT NULL,
			"actorSig" text NOT NULL,
			"previousHash" text NOT NULL,
			CONSTRAINT "pk_heartlink_kt_log" PRIMARY KEY ("leafIndex")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_kt_log_user_id_directory_rev" ON "heartlink_kt_log" ("userId", "directoryRev")`);
		await queryRunner.query(`CREATE TABLE "heartlink_kt_head" (
			"frontier" text NOT NULL,
			"logId" text NOT NULL,
			"treeSize" bigint NOT NULL,
			"root" text NOT NULL,
			"signedHead" text NOT NULL,
			"createdAt" timestamptz NOT NULL,
			CONSTRAINT "pk_heartlink_kt_head" PRIMARY KEY ("logId", "treeSize")
		)`);
		await queryRunner.query(`CREATE TABLE "heartlink_agent_delegation" (
			"delegationId" text NOT NULL,
			"userId" text NOT NULL,
			"agentDeviceId" text NOT NULL,
			"tokenBindingId" text NOT NULL,
			"scopeKind" text NOT NULL,
			"scopeValues" jsonb NOT NULL,
			"mode" text NOT NULL,
			"historyMode" text NOT NULL,
			"notBefore" timestamptz NOT NULL,
			"expiresAt" timestamptz NOT NULL,
			"leaseSeconds" integer NOT NULL DEFAULT 604800,
			"autoRenew" boolean NOT NULL DEFAULT true,
			"lastRenewedAt" timestamptz NOT NULL,
			"identityGen" integer NOT NULL,
			"serial" integer NOT NULL,
			"cert" text NOT NULL,
			"revokedAt" timestamptz,
			"cutoffs" jsonb NOT NULL,
			CONSTRAINT "pk_heartlink_agent_delegation" PRIMARY KEY ("delegationId")
		)`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_agent_delegation_user_id" ON "heartlink_agent_delegation" ("userId")`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_agent_delegation_agent_device_id" ON "heartlink_agent_delegation" ("agentDeviceId")`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_agent_delegation_token_binding_id" ON "heartlink_agent_delegation" ("tokenBindingId")`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_agent_delegation_expires_at" ON "heartlink_agent_delegation" ("expiresAt")`);
		await queryRunner.query(`CREATE TABLE "heartlink_blob" (
			"blobId" text NOT NULL,
			"uploaderId" text NOT NULL,
			"convId" text NOT NULL,
			"cipherManifestHash" text NOT NULL,
			"cipherBytes" bigint NOT NULL,
			"uploadState" text NOT NULL,
			"messageId" text,
			"referenceExpiry" timestamptz NOT NULL,
			"objectPath" text NOT NULL,
			"caseRefs" jsonb NOT NULL,
			CONSTRAINT "pk_heartlink_blob" PRIMARY KEY ("blobId")
		)`);
		await queryRunner.query(`CREATE TABLE "heartlink_abuse_case" (
			"reportId" text NOT NULL,
			"convId" text NOT NULL,
			"reporterSubject" text NOT NULL,
			"respondentSubject" text NOT NULL,
			"accessSnapshot" jsonb NOT NULL,
			"compatibilityId" text,
			"caseKeyId" text NOT NULL,
			"createdAt" timestamptz NOT NULL,
			CONSTRAINT "pk_heartlink_abuse_case" PRIMARY KEY ("reportId")
		)`);
		await queryRunner.query(`CREATE TABLE "heartlink_abuse_appeal" (
			"appealId" text NOT NULL,
			"reportId" text NOT NULL,
			"convId" text NOT NULL,
			"respondentSubject" text NOT NULL,
			"mainMessageId" text NOT NULL,
			"accusedConvSeqs" jsonb NOT NULL,
			"allowedMinSeq" bigint NOT NULL,
			"allowedMaxSeq" bigint NOT NULL,
			"stopReasons" jsonb NOT NULL,
			"maxItems" integer NOT NULL,
			"deadlineAt" timestamptz,
			"round" integer NOT NULL,
			"state" text NOT NULL,
			"outcome" text,
			"noticeAt" timestamptz,
			"resolvedAt" timestamptz,
			"openingHead" text NOT NULL,
			"noticePolicy" text NOT NULL,
			"usedQuota" integer NOT NULL,
			"caseKeyId" text NOT NULL,
			"caseHoldUntil" timestamptz,
			"version" integer NOT NULL,
			"purgedAt" timestamptz,
			CONSTRAINT "pk_heartlink_abuse_appeal" PRIMARY KEY ("appealId")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_abuse_appeal_report_id" ON "heartlink_abuse_appeal" ("reportId")`);
		await queryRunner.query(`CREATE TABLE "heartlink_abuse_evidence" (
			"evidenceId" text NOT NULL,
			"reportId" text NOT NULL,
			"actorUserId" text NOT NULL,
			"submitterRole" text NOT NULL,
			"appealId" text,
			"round" integer NOT NULL,
			"requestId" text NOT NULL,
			"messageId" text NOT NULL,
			"convId" text NOT NULL,
			"convSeq" bigint NOT NULL,
			"serverCreatedAt" bigint NOT NULL,
			"selectedAttachments" jsonb NOT NULL,
			"sourceMessageDeletedAt" bigint,
			"caseKeyId" text NOT NULL,
			"packageCiphertext" text NOT NULL,
			"verifierVersion" text NOT NULL,
			"verificationLevel" text NOT NULL,
			"peerReceipt" text,
			"verificationStatus" text NOT NULL,
			"accessAuditRef" text NOT NULL,
			CONSTRAINT "pk_heartlink_abuse_evidence" PRIMARY KEY ("evidenceId")
		)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_abuse_evidence_report_id_actor_user_id_round_req" ON "heartlink_abuse_evidence" ("reportId", "actorUserId", "round", "requestId", "convSeq")`);
		await queryRunner.query(`CREATE TABLE "heartlink_abuse_submission" (
			"actorUserId" text NOT NULL,
			"opKind" text NOT NULL,
			"reportId" text NOT NULL,
			"round" integer NOT NULL,
			"requestId" text NOT NULL,
			"packageHash" text NOT NULL,
			"binding" text NOT NULL,
			"receipt" text NOT NULL,
			CONSTRAINT "pk_heartlink_abuse_submission" PRIMARY KEY ("actorUserId", "opKind", "reportId", "round", "requestId")
		)`);
		await queryRunner.query(`CREATE TABLE "heartlink_case_hold" (
			"reportId" text NOT NULL,
			"convId" text NOT NULL,
			"convSeq" bigint NOT NULL,
			"historicalAuth" text NOT NULL,
			"deleteEventId" text,
			"active" boolean NOT NULL DEFAULT true,
			"caseHoldUntil" timestamptz,
			CONSTRAINT "pk_heartlink_case_hold" PRIMARY KEY ("reportId", "convId", "convSeq")
		)`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_case_hold_conv_id_conv_seq_active" ON "heartlink_case_hold" ("convId", "convSeq", "active")`);
		await queryRunner.query(`CREATE TABLE "heartlink_pruned_slot" ("convId" text NOT NULL, "convSeq" bigint NOT NULL, CONSTRAINT "pk_heartlink_pruned_slot" PRIMARY KEY ("convId", "convSeq"))`);
		await queryRunner.query(`CREATE TABLE "heartlink_spent_send" ("replayId" text NOT NULL, "chainId" text NOT NULL, "senderCounter" bigint NOT NULL, "wireHash" text NOT NULL, CONSTRAINT "pk_heartlink_spent_send" PRIMARY KEY ("replayId"))`);
		await queryRunner.query(`CREATE TABLE "heartlink_delivery_outbox" ("messageId" text NOT NULL, "convId" text NOT NULL, "convSeq" bigint NOT NULL, CONSTRAINT "pk_heartlink_delivery_outbox" PRIMARY KEY ("messageId"))`);
		await queryRunner.query(`CREATE INDEX "idx_heartlink_spent_send_chain" ON "heartlink_spent_send" ("chainId", "senderCounter")`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_case" ADD CONSTRAINT "fk_heartlink_abuse_case_compatibilityid" FOREIGN KEY ("compatibilityId") REFERENCES "abuse_user_report" ("id") ON DELETE SET NULL`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_appeal" ADD CONSTRAINT "fk_heartlink_abuse_appeal_reportid" FOREIGN KEY ("reportId") REFERENCES "heartlink_abuse_case" ("reportId") ON DELETE CASCADE`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_submission" ADD CONSTRAINT "fk_heartlink_abuse_submission_reportid" FOREIGN KEY ("reportId") REFERENCES "heartlink_abuse_case" ("reportId") ON DELETE CASCADE`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_evidence" ADD CONSTRAINT "fk_heartlink_abuse_evidence_reportid" FOREIGN KEY ("reportId") REFERENCES "heartlink_abuse_case" ("reportId") ON DELETE CASCADE`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_evidence" ADD CONSTRAINT "fk_heartlink_abuse_evidence_appealid" FOREIGN KEY ("appealId") REFERENCES "heartlink_abuse_appeal" ("appealId") ON DELETE CASCADE`);
		await queryRunner.query(`ALTER TABLE "heartlink_case_hold" ADD CONSTRAINT "fk_heartlink_case_hold_reportid" FOREIGN KEY ("reportId") REFERENCES "heartlink_abuse_case" ("reportId") ON DELETE CASCADE`);
		await queryRunner.query(`ALTER TABLE "heartlink_key_envelope" ADD CONSTRAINT "fk_heartlink_key_envelope_convid" FOREIGN KEY ("convId", "epoch") REFERENCES "heartlink_conversation_epoch" ("convId", "epoch") ON DELETE CASCADE`);
		await queryRunner.query(`CREATE TABLE "heartlink_kt_node" ("position" text NOT NULL, "hash" text NOT NULL, CONSTRAINT "pk_heartlink_kt_node" PRIMARY KEY ("position"))`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_identity_active_opaque" ON "heartlink_identity" ("opaqueAccountId") WHERE (status = 'active'::text)`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_epoch_op" ON "heartlink_conversation_epoch" ("convId", "actorId", "opId")`);
		await queryRunner.query(`ALTER TABLE "chat_message" ADD CONSTRAINT "ck_chat_message_encryption" CHECK ("encryptionVersion" = 0 OR ("encryptionVersion" = 1 AND num_nonnulls("toUserId", "toRoomId") = 1 AND "text" IS NULL AND "fileId" IS NULL AND "uri" IS NULL AND cardinality("reactions") = 0 AND "convId" IS NOT NULL AND "epoch" > 0 AND "epoch" IS NOT NULL AND "convSeq" > 0 AND "convSeq" IS NOT NULL AND "serverCreatedAt" IS NOT NULL AND "senderDeviceId" IS NOT NULL AND "clientMsgId" IS NOT NULL AND "senderCounter" IS NOT NULL AND "senderCounter" >= 0 AND "wireHash" IS NOT NULL AND "frankingTag" IS NOT NULL AND "stampBody" IS NOT NULL AND "serverStamp" IS NOT NULL AND "kind" IS NOT NULL AND (("kind" = 'message' AND "targetId" IS NULL) OR ("kind" IN ('delete', 'react', 'unreact') AND "targetId" IS NOT NULL))))`);
		await queryRunner.query(`CREATE TABLE "heartlink_sync_slot" ("userId" text NOT NULL, "position" bigint NOT NULL, "convId" text NOT NULL, "convSeq" bigint NOT NULL, CONSTRAINT "pk_heartlink_sync_slot" PRIMARY KEY ("userId", "position"))`);
		await queryRunner.query(`CREATE UNIQUE INDEX "idx_heartlink_sync_slot_sequence" ON "heartlink_sync_slot" ("userId", "convId", "convSeq")`);
	}

	async down(queryRunner) {
		const [{ occupied }] = await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM "heartlink_identity")
			OR EXISTS (SELECT 1 FROM "heartlink_device")
			OR EXISTS (SELECT 1 FROM "heartlink_vault_blob")
			OR EXISTS (SELECT 1 FROM "heartlink_conversation")
			OR EXISTS (SELECT 1 FROM "heartlink_conversation_epoch")
			OR EXISTS (SELECT 1 FROM "heartlink_key_envelope")
			OR EXISTS (SELECT 1 FROM "heartlink_message_tombstone")
			OR EXISTS (SELECT 1 FROM "heartlink_kt_log")
			OR EXISTS (SELECT 1 FROM "heartlink_kt_head")
			OR EXISTS (SELECT 1 FROM "heartlink_agent_delegation")
			OR EXISTS (SELECT 1 FROM "heartlink_blob")
			OR EXISTS (SELECT 1 FROM "heartlink_abuse_case")
			OR EXISTS (SELECT 1 FROM "heartlink_abuse_appeal")
			OR EXISTS (SELECT 1 FROM "heartlink_abuse_evidence")
			OR EXISTS (SELECT 1 FROM "heartlink_abuse_submission")
			OR EXISTS (SELECT 1 FROM "heartlink_case_hold")
			OR EXISTS (SELECT 1 FROM chat_message WHERE "encryptionVersion" <> 0)
			OR EXISTS (SELECT 1 FROM chat_room WHERE "protocolVersion" <> 0 OR "currentEpoch" <> 0 OR "rosterRev" <> 0 OR "metaRev" <> 0 OR NOT "historyVisibleToNewMembers" OR "terminatedAt" IS NOT NULL OR "terminationRecord" IS NOT NULL OR "terminationStamp" IS NOT NULL OR "metadataCiphertext" IS NOT NULL)
			OR EXISTS (SELECT 1 FROM chat_room_invitation WHERE num_nonnulls(nonce, "expiresAt", "signedInvite", "inviteeIdentityGen", "previewMetaRev", "previewCipherHash", "previewEnvelope", "consumedAt") > 0)
			OR EXISTS (SELECT 1 FROM chat_room_membership WHERE "joinedEpoch" <> 0 OR "historyFloor" <> 1)
			OR EXISTS (SELECT 1 FROM "heartlink_pruned_slot")
			OR EXISTS (SELECT 1 FROM "heartlink_spent_send")
			OR EXISTS (SELECT 1 FROM "heartlink_delivery_outbox")
			OR EXISTS (SELECT 1 FROM "heartlink_kt_node")
			OR EXISTS (SELECT 1 FROM "heartlink_sync_slot") AS occupied`);
		if (occupied) throw new Error('Heartlink data must be preserved.');
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_case" DROP CONSTRAINT "fk_heartlink_abuse_case_compatibilityid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_appeal" DROP CONSTRAINT "fk_heartlink_abuse_appeal_reportid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_submission" DROP CONSTRAINT "fk_heartlink_abuse_submission_reportid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_evidence" DROP CONSTRAINT "fk_heartlink_abuse_evidence_reportid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_abuse_evidence" DROP CONSTRAINT "fk_heartlink_abuse_evidence_appealid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_case_hold" DROP CONSTRAINT "fk_heartlink_case_hold_reportid"`);
		await queryRunner.query(`ALTER TABLE "heartlink_key_envelope" DROP CONSTRAINT "fk_heartlink_key_envelope_convid"`);
		await queryRunner.query(`ALTER TABLE "chat_message" DROP CONSTRAINT "ck_chat_message_encryption"`);
		await queryRunner.query(`DROP TABLE "heartlink_sync_slot"`);
		await queryRunner.query(`DROP TABLE "heartlink_kt_node"`);
		await queryRunner.query(`DROP TABLE "heartlink_delivery_outbox"`);
		await queryRunner.query(`DROP TABLE "heartlink_spent_send"`);
		await queryRunner.query(`DROP TABLE "heartlink_pruned_slot"`);
		await queryRunner.query(`DROP TABLE "heartlink_case_hold"`);
		await queryRunner.query(`DROP TABLE "heartlink_abuse_submission"`);
		await queryRunner.query(`DROP TABLE "heartlink_abuse_evidence"`);
		await queryRunner.query(`DROP TABLE "heartlink_abuse_appeal"`);
		await queryRunner.query(`DROP TABLE "heartlink_abuse_case"`);
		await queryRunner.query(`DROP TABLE "heartlink_blob"`);
		await queryRunner.query(`DROP TABLE "heartlink_agent_delegation"`);
		await queryRunner.query(`DROP TABLE "heartlink_kt_head"`);
		await queryRunner.query(`DROP TABLE "heartlink_kt_log"`);
		await queryRunner.query(`DROP TABLE "heartlink_message_tombstone"`);
		await queryRunner.query(`DROP TABLE "heartlink_key_envelope"`);
		await queryRunner.query(`DROP TABLE "heartlink_conversation_epoch"`);
		await queryRunner.query(`DROP TABLE "heartlink_conversation"`);
		await queryRunner.query(`DROP TABLE "heartlink_vault_blob"`);
		await queryRunner.query(`DROP TABLE "heartlink_device"`);
		await queryRunner.query(`DROP TABLE "heartlink_identity"`);
		await queryRunner.query(`ALTER TABLE "chat_room_invitation"
			DROP COLUMN "nonce",
			DROP COLUMN "expiresAt",
			DROP COLUMN "signedInvite",
			DROP COLUMN "inviteeIdentityGen",
			DROP COLUMN "previewMetaRev",
			DROP COLUMN "previewCipherHash",
			DROP COLUMN "previewEnvelope",
			DROP COLUMN "consumedAt"`);
		await queryRunner.query(`ALTER TABLE "chat_room_membership"
			DROP COLUMN "joinedEpoch",
			DROP COLUMN "historyFloor"`);
		await queryRunner.query(`ALTER TABLE "chat_room"
			DROP COLUMN "protocolVersion",
			DROP COLUMN "currentEpoch",
			DROP COLUMN "rosterRev",
			DROP COLUMN "historyVisibleToNewMembers",
			DROP COLUMN "metaRev",
			DROP COLUMN "metadataCiphertext",
			DROP COLUMN "terminatedAt",
			DROP COLUMN "terminationRecord",
			DROP COLUMN "terminationStamp"`);
		await queryRunner.query(`DROP INDEX "idx_chat_message_conv_id_sender_device_id_client_msg_id"`);
		await queryRunner.query(`DROP INDEX "idx_chat_message_conv_id_epoch_sender_device_id_sender_counter"`);
		await queryRunner.query(`DROP INDEX "idx_chat_message_conv_id_conv_seq"`);
		await queryRunner.query(`ALTER TABLE "chat_message"
			DROP COLUMN "encryptionVersion",
			DROP COLUMN "convId",
			DROP COLUMN "epoch",
			DROP COLUMN "convSeq",
			DROP COLUMN "serverCreatedAt",
			DROP COLUMN "senderDeviceId",
			DROP COLUMN "delegationId",
			DROP COLUMN "clientMsgId",
			DROP COLUMN "senderCounter",
			DROP COLUMN "wire",
			DROP COLUMN "wireHash",
			DROP COLUMN "frankingTag",
			DROP COLUMN "stampBody",
			DROP COLUMN "serverStamp",
			DROP COLUMN "kind",
			DROP COLUMN "targetId",
			DROP COLUMN "reactionOpRef"`);
	}
}

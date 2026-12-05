/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class HeartlinkCasesAndDelegations1796475006336 {
	name = 'HeartlinkCasesAndDelegations1796475006336';

	async up(queryRunner) {
		await queryRunner.query('CREATE TABLE "heartlink_case_part" ("reportId" text NOT NULL, "role" text NOT NULL, "requestId" text NOT NULL, "blobId" text NOT NULL, "index" integer NOT NULL, "size" integer NOT NULL, "sealed" text NOT NULL, "expiresAt" timestamptz, "evidenceId" text, CONSTRAINT "pk_heartlink_case_part" PRIMARY KEY ("reportId","role","requestId","blobId","index"), CONSTRAINT "fk_heartlink_case_part_reportid" FOREIGN KEY ("reportId") REFERENCES "heartlink_abuse_case"("reportId") ON DELETE CASCADE)');
		await queryRunner.query('ALTER TABLE "heartlink_case_hold" ADD "messageId" text, ADD "deleteReceipt" text');
		await queryRunner.query('CREATE TABLE "heartlink_agent_challenge" ("nonce" text NOT NULL, "tokenBindingId" text NOT NULL, "expiresAt" timestamptz NOT NULL, CONSTRAINT "pk_heartlink_agent_challenge" PRIMARY KEY ("nonce"))');
		await queryRunner.query('ALTER TABLE "heartlink_agent_delegation" ADD "grantedAt" timestamptz NOT NULL DEFAULT now(), ADD "securityRev" integer NOT NULL DEFAULT 0, ADD "tokenExpiresAt" timestamptz, ADD "refreshHash" text');
		await queryRunner.query('ALTER TABLE "heartlink_abuse_submission" ADD "createdAt" timestamptz NOT NULL DEFAULT now(), ADD "pendingNotice" text');
		await queryRunner.query('ALTER TABLE "heartlink_kt_head" ADD "witnesses" text array');
		await queryRunner.query('ALTER TABLE "heartlink_kt_log" ADD "grantSnapshot" text');
	}

	async down(queryRunner) {
		await queryRunner.query('DROP TABLE "heartlink_case_part"');
		await queryRunner.query('ALTER TABLE "heartlink_kt_log" DROP COLUMN "grantSnapshot"');
		await queryRunner.query('ALTER TABLE "heartlink_kt_head" DROP COLUMN "witnesses"');
		await queryRunner.query('ALTER TABLE "heartlink_abuse_submission" DROP COLUMN "createdAt", DROP COLUMN "pendingNotice"');
		await queryRunner.query('ALTER TABLE "heartlink_agent_delegation" DROP COLUMN "refreshHash", DROP COLUMN "tokenExpiresAt", DROP COLUMN "securityRev", DROP COLUMN "grantedAt"');
		await queryRunner.query('ALTER TABLE "heartlink_case_hold" DROP COLUMN "messageId", DROP COLUMN "deleteReceipt"');
		await queryRunner.query('DROP TABLE "heartlink_agent_challenge"');
	}
}

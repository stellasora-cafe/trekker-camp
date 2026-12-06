/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class HeartlinkAbuseIndexes1796546469260 {
	name = 'HeartlinkAbuseIndexes1796546469260';

	async up(queryRunner) {
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_heartlink_abuse_submission_pending_notice" ON "heartlink_abuse_submission" ("pendingNotice")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_heartlink_abuse_appeal_purge" ON "heartlink_abuse_appeal" ("state", "purgedAt", "caseHoldUntil")`);
	}

	async down(queryRunner) {
		await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_heartlink_abuse_appeal_purge"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_heartlink_abuse_submission_pending_notice"`);
	}
}

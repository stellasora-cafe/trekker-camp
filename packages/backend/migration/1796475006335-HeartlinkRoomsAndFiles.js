/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class HeartlinkRoomsAndFiles1796475006335 {
	name = 'HeartlinkRoomsAndFiles1796475006335';

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE chat_room ADD COLUMN "policyRev" integer NOT NULL DEFAULT 1, ADD COLUMN "metadataRecord" text, ADD COLUMN "policyRecord" text`);
		await queryRunner.query(`ALTER TABLE heartlink_blob ADD COLUMN "streamKind" text NOT NULL DEFAULT 'original', ADD COLUMN "expectedParts" bigint NOT NULL DEFAULT 1, ADD COLUMN manifest text`);
		await queryRunner.query(`CREATE TABLE heartlink_room_control ("convId" text NOT NULL, "convSeq" bigint NOT NULL, record text NOT NULL, kind text NOT NULL, "stampBody" text NOT NULL, "serverStamp" text NOT NULL, CONSTRAINT pk_heartlink_room_control PRIMARY KEY ("convId", "convSeq"))`);
	}

	async down(queryRunner) {
		if ((await queryRunner.query(`SELECT EXISTS (SELECT FROM heartlink_room_control UNION ALL SELECT FROM heartlink_blob UNION ALL SELECT FROM chat_room WHERE "protocolVersion" = 1) AS used`))[0].used) {
			throw new Error('Restore the pre-upgrade backup to roll back active encrypted rooms or files.');
		}
		await queryRunner.query('DROP TABLE heartlink_room_control');
		await queryRunner.query('ALTER TABLE heartlink_blob DROP COLUMN "streamKind", DROP COLUMN "expectedParts", DROP COLUMN manifest');
		await queryRunner.query('ALTER TABLE chat_room DROP COLUMN "policyRev", DROP COLUMN "metadataRecord", DROP COLUMN "policyRecord"');
	}
}

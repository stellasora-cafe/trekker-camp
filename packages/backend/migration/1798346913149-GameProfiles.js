/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class GameProfiles1798346913149 {
    name = 'GameProfiles1798346913149';

    async up(queryRunner) {
        await queryRunner.query(`CREATE TABLE "game_profile" (
            "id" character varying(32) NOT NULL,
            "userId" character varying(32) NOT NULL,
            "region" character varying(8) NOT NULL,
            "uid" character varying(32) NOT NULL,
            "active" boolean NOT NULL,
            "primary" boolean NOT NULL,
            "revision" integer NOT NULL,
            "visibility" jsonb NOT NULL,
            "profile" jsonb NOT NULL,
            "fieldTimes" jsonb NOT NULL,
            "history" jsonb NOT NULL,
            "stats" jsonb NOT NULL,
            "affinity" jsonb NOT NULL,
            "affinityAt" TIMESTAMP WITH TIME ZONE,
            "updatedAt" TIMESTAMP WITH TIME ZONE,
            CONSTRAINT "PK_game_profile" PRIMARY KEY ("id"),
            CONSTRAINT "FK_game_profile_owner" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE
        )`);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_game_profile_account" ON "game_profile" ("userId", "region", "uid")');
    }

    async down(queryRunner) {
        await queryRunner.query('DROP TABLE "game_profile"');
    }
}

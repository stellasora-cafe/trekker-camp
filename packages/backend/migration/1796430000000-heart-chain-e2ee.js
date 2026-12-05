/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class HeartChainE2ee1796430000000 {
    name = 'HeartChainE2ee1796430000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE TABLE "chat_e2ee_device" ("id" varchar(32) NOT NULL, "userId" varchar(32) NOT NULL, "deviceId" smallint NOT NULL, "deviceClass" varchar(16) NOT NULL, "registrationId" integer NOT NULL, "identityEd25519" varchar(64) NOT NULL, "identityX25519" varchar(64) NOT NULL, "identityX25519Sig" varchar(128) NOT NULL, "signedPreKeyId" integer NOT NULL, "signedPreKey" varchar(64) NOT NULL, "signedPreKeySig" varchar(128) NOT NULL, "kyberPreKeyId" integer NOT NULL, "kyberPublic" varchar(4096) NOT NULL, "kyberSig" varchar(128) NOT NULL, CONSTRAINT "PK_chat_e2ee_device" PRIMARY KEY ("id"), CONSTRAINT "FK_chat_e2ee_device_user" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE)`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_chat_e2ee_device_user" ON "chat_e2ee_device" ("userId")`);
        await queryRunner.query(`CREATE TABLE "chat_e2ee_onetime_prekey" ("id" varchar(32) NOT NULL, "userId" varchar(32) NOT NULL, "deviceId" smallint NOT NULL, "preKeyId" integer NOT NULL, "publicKey" varchar(64) NOT NULL, CONSTRAINT "PK_chat_e2ee_otk" PRIMARY KEY ("id"), CONSTRAINT "FK_chat_e2ee_otk_user" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE)`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_chat_e2ee_otk_key" ON "chat_e2ee_onetime_prekey" ("userId", "deviceId", "preKeyId")`);
        await queryRunner.query(`ALTER TABLE "chat_message" ADD "e2ee" jsonb`);
    }

    async down(queryRunner) {
        await queryRunner.query(`ALTER TABLE "chat_message" DROP COLUMN "e2ee"`);
        await queryRunner.query(`DROP TABLE "chat_e2ee_onetime_prekey"`);
        await queryRunner.query(`DROP TABLE "chat_e2ee_device"`);
    }
}

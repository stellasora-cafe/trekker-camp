/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class ArticleDraftRevision1797515479547 {
    name = 'ArticleDraftRevision1797515479547';

    async up(queryRunner) {
        await queryRunner.query('ALTER TABLE "note_draft" ADD "articleRevision" integer NOT NULL DEFAULT 0');
    }

    async down(queryRunner) {
        await queryRunner.query('ALTER TABLE "note_draft" DROP COLUMN "articleRevision"');
    }
}

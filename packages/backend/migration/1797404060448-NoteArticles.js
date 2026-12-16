/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class NoteArticles1797404060448 {
    name = 'NoteArticles1797404060448';

    async up(queryRunner) {
        await queryRunner.query('ALTER TABLE "note" ADD "article" jsonb, ADD "articleBody" text');
        await queryRunner.query('ALTER TABLE "note_draft" ADD "article" jsonb');
    }

    async down(queryRunner) {
        await queryRunner.query('ALTER TABLE "note_draft" DROP COLUMN "article"');
        await queryRunner.query('ALTER TABLE "note" DROP COLUMN "articleBody", DROP COLUMN "article"');
    }
}

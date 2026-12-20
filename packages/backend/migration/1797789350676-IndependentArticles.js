/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { loadConfig } from '../built/config.js';

// Keep the old excerpt rules independent of future application builds.
function excerpt(input) {
    let value = '';
    function visit(nodes) {
        for (const node of nodes) {
            if (value.length >= 320) break;
            if (node.type === 'fn' && ['img', 'potentials'].includes(node.props.name)) continue;
            if (node.type === 'text') value += node.props.text.slice(0, 322);
            else if (node.type === 'blockCode' || node.type === 'inlineCode') value += node.props.code.slice(0, 322);
            else if (node.children?.length) visit(node.children);
            else value += mfm.toString(node).slice(0, 322);
        }
    }
    visit(mfm.parse(input));
    return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 160).join('');
}

export class IndependentArticles1797789350676 {
    name = 'IndependentArticles1797789350676';

    async up(queryRunner) {
        await queryRunner.query(`ALTER TABLE "note"
            ADD "revision" integer NOT NULL DEFAULT 0,
            ADD "replyRevision" integer NOT NULL DEFAULT 0,
            ADD "editCount" smallint NOT NULL DEFAULT 0,
            ADD "editedAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`CREATE TABLE "article" (
            "id" varchar(32) PRIMARY KEY,
            "userId" varchar(32) NOT NULL,
            "postId" varchar(32),
            "visibility" varchar(32) NOT NULL,
            "cw" varchar(512),
            "article" jsonb NOT NULL,
            "text" text NOT NULL,
            "articleBody" text NOT NULL,
            "fileIds" varchar(32)[] NOT NULL,
            "mentions" varchar(32)[] NOT NULL,
            "tags" varchar(128)[] NOT NULL,
            "emojis" varchar(128)[] NOT NULL,
            "attachedFileTypes" varchar(256)[] NOT NULL,
            "revision" integer NOT NULL DEFAULT 0,
            "editedAt" TIMESTAMP WITH TIME ZONE,
            CONSTRAINT "FK_article_author" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE,
            CONSTRAINT "FK_article_post" FOREIGN KEY ("postId") REFERENCES "note"("id") ON DELETE SET NULL
        )`);
        await queryRunner.query('CREATE INDEX "IDX_article_author" ON "article" ("userId", "id")');

        await queryRunner.query('CREATE UNIQUE INDEX "IDX_article_post" ON "article" ("postId")');

        // The legacy URL, author, audience, timestamps and all interaction FKs stay on the same note.
        await queryRunner.query(`INSERT INTO "article" ("id", "userId", "postId", "visibility", "cw",
            "article", "text", "articleBody", "fileIds", "mentions", "tags", "emojis", "attachedFileTypes")
            SELECT id, "userId", id, visibility::text, cw, article - 'intro',
                COALESCE(text, article->>'title'),
                "articleBody", "fileIds", mentions, tags, emojis, "attachedFileTypes"
            FROM "note" WHERE article IS NOT NULL`);

        // Keep body-only tags and mentions off public shares. Preserve recipients on restricted posts
        // so existing discussion links keep working for users mentioned in the original article.
        const prefix = loadConfig().url + '/articles/read/';
        const publications = await queryRunner.query(`SELECT id, article->>'intro' AS intro, cw
            FROM "note" WHERE article IS NOT NULL`);
        for (const { id, intro, cw } of publications) {
            if (intro) {
                // Load only one body at a time, and only if the intro could have supplied the old summary.
                const [row] = await queryRunner.query('SELECT "articleBody", article FROM "article" WHERE id = $1', [id]);
                await queryRunner.query('UPDATE "article" SET text = $2 WHERE id = $1',
                    [id, excerpt(row.articleBody) || row.article.title]);
            }
            const nodes = [...mfm.parse(intro ?? ''), ...mfm.parse(cw ?? '')];
            const values = (type, key) => mfm.extract(nodes, node => node.type === type).map(node => node.props[key]);
            await queryRunner.query(`UPDATE "note" SET
                text = $2, article = NULL, "articleBody" = NULL, "fileIds" = '{}', "attachedFileTypes" = '{}',
                tags = ARRAY(SELECT unnest(tags) INTERSECT SELECT unnest($3::varchar[])),
                emojis = ARRAY(SELECT unnest(emojis) INTERSECT SELECT unnest($4::varchar[])),
                mentions = CASE WHEN visibility = 'followers' THEN mentions ELSE
                    ARRAY(SELECT id FROM "user" WHERE id = ANY("note".mentions) AND "usernameLower" = ANY($5::varchar[])) END
                WHERE id = $1`, [id, [intro, prefix + id].filter(Boolean).join('\n\n'),
                values('hashtag', 'hashtag').map(tag => tag.normalize('NFKC').toLowerCase()),
                values('emojiCode', 'name'), values('mention', 'username').map(name => name.toLowerCase())]);
        }
    }

    async down(queryRunner) {
        // A single legacy note cannot represent independent publications or revision-scoped discussions.
        const [unsafe] = await queryRunner.query(`SELECT 1 FROM "article" WHERE "postId" IS DISTINCT FROM id OR revision <> 0
            UNION ALL SELECT 1 FROM "note" WHERE revision <> 0
            UNION ALL SELECT 1 FROM "note_draft" WHERE article ? 'sourceId' LIMIT 1`);
        if (unsafe) throw new Error('Independent articles or edits exist. Keep the schema and restore the application in maintenance mode.');
        const prefix = loadConfig().url + '/articles/read/';
        const posts = await queryRunner.query(`SELECT a.id, n.text FROM "article" a JOIN "note" n ON n.id = a."postId"`);
        for (const { id, text } of posts) {
            const url = prefix + id;
            if (text !== url && !text?.endsWith('\n\n' + url)) throw new Error('Cannot recover the original article intro safely.');
            const intro = text === url ? null : text.slice(0, -url.length - 2);
            await queryRunner.query(`UPDATE "note" n SET
                article = a.article || CASE WHEN $2::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('intro', $2::text) END,
                text = COALESCE($3, a.text), "articleBody" = a."articleBody", "fileIds" = a."fileIds",
                "attachedFileTypes" = a."attachedFileTypes", tags = a.tags, emojis = a.emojis, mentions = a.mentions
                FROM "article" a WHERE a."postId" = n.id AND a.id = $1`, [id, intro, intro && excerpt(intro) || null]);
        }
        await queryRunner.query('DROP TABLE "article"');
        await queryRunner.query('ALTER TABLE "note" DROP COLUMN "editedAt", DROP COLUMN "editCount", DROP COLUMN "replyRevision", DROP COLUMN "revision"');
    }
}

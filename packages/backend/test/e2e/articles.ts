/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { strict as assert } from 'node:assert';
import { beforeAll, describe, test } from 'vitest';
import { MAX_ARTICLE_TEXT_LENGTH, MAX_NOTE_TEXT_LENGTH } from '@/const.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { IdService } from '@/core/IdService.js';
import { loadConfig } from '@/config.js';
import { api, castAsError, failedApiCall, initTestDb, signup, uploadFile } from '../utils.js';
import type { entities } from 'misskey-js';

describe('Articles', () => {
	let author: entities.SignupResponse;
	let reader: entities.SignupResponse;
	const article = { title: '长篇解析', body: '第一段 **重点**', coverId: null };

	beforeAll(async () => {
		await signup({ username: 'root' });
		author = await signup({ username: 'writer' });
		reader = await signup({ username: 'reader' });
	}, 60000);

	test('saves, reopens and publishes a 200,000-character article without sending the body on timelines', async () => {
		const prefix = '$[x3 营地笔记]\n**开场**\n';
		const suffix = '\n#星塔旅人 🌠';
		const body = prefix + '旅'.repeat(MAX_ARTICLE_TEXT_LENGTH - Array.from(prefix + suffix).length) + suffix;
		const draft = await api('notes/drafts/create', { article: { ...article, title: '', body: '' } }, author);
		assert.equal(draft.status, 200);
		const draftId = draft.body.createdDraft.id;
		const data = { ...article, body };
		const updated = await api('notes/drafts/update', { draftId, article: data, articleRevision: draft.body.createdDraft.articleRevision }, author);
		assert.equal(updated.status, 200);
		assert.equal(updated.body.updatedDraft.article?.length, MAX_ARTICLE_TEXT_LENGTH);
		const drafts = await api('notes/drafts/list', { isArticle: true }, author);
		assert.equal(drafts.body[0].id, draftId);
		assert.ok(drafts.body[0].text!.length < 500);
		assert.deepEqual((await api('notes/drafts/list', { isArticle: false }, author)).body, []);
		assert.deepEqual((await api('notes/drafts/list', { draftId }, reader)).body, []);
		const restored = await api('notes/drafts/list', { draftId, isArticle: true }, author);
		assert.equal(restored.body[0].text, body);
		const articleRevision = restored.body[0].articleRevision;
		const publish = await api('notes/create', { article: data, articleDraftId: draftId, articleRevision }, author);
		assert.equal(publish.status, 200);
		const note = publish.body.createdNote;
		assert.equal(note.article?.title, data.title);
		assert.equal(note.article?.body, undefined);
		assert.ok(note.text!.startsWith('营地笔记 开场'));
		assert.ok(note.text!.length <= 160);
		assert.deepEqual((await api('notes/drafts/list', { draftId }, author)).body, []);
		const duplicate = await api('notes/create', { article, articleDraftId: draftId, articleRevision }, author);
		assert.equal(castAsError(duplicate.body).error.code, 'ARTICLE_DRAFT_UNAVAILABLE');
		assert.deepEqual((await api('users/notes', { userId: author.id }, reader)).body, []);
		assert.equal((await api('notes/show', { noteId: note.id }, reader)).status, 400);
		const articles = await api('users/notes', { userId: author.id, withArticlesOnly: true }, reader);
		assert.deepEqual(articles.body.map(n => n.id), [note.id]);
		assert.equal(articles.body[0].article?.body, undefined);
		const articleId = note.id;
		assert.equal((await api('articles/show', { articleId }, reader)).body.article?.body, undefined);
		const full = await api('articles/show', { articleId, withBody: true }, reader);
		assert.equal(full.body.article?.body, body);
		assert.deepEqual(full.body.tags, ['星塔旅人']);

		const url = `${loadConfig().url}/articles/read/${articleId}`;
		const reference = (await api('notes/create', { text: '参考资料' }, reader)).body.createdNote;
		const launch = (await api('notes/create', { text: '读一读\n\n' + url, articleShareId: articleId, renoteId: reference.id }, author)).body.createdNote;
		assert.notEqual(launch.id, articleId);
		assert.equal(launch.renoteId, reference.id);
		assert.equal(launch.article, undefined);
		const reply = (await api('notes/create', { text: '读完啦', replyId: launch.id }, reader)).body.createdNote;
		const unchanged = await api('notes/create', { article: { ...data, sourceId: articleId, sourceRevision: 0 } }, author);
		assert.equal(unchanged.body.createdNote.revision, 0);
		assert.equal((await api('notes/replies', { noteId: launch.id }, reader)).body[0].id, reply.id);
		const edit = { ...article, sourceId: articleId, sourceRevision: 0, body: '修改后的正文' };
		const saved = (await api('notes/drafts/create', { article: edit }, author)).body.createdDraft;
		assert.equal(saved.article?.sourceId, articleId);
		assert.equal((await api('articles/show', { articleId, withBody: true }, reader)).body.article?.body, body);
		assert.equal((await api('notes/create', { article: edit }, reader)).status, 400);
		const changed = await api('notes/create', { article: edit, articleDraftId: saved.id, articleRevision: saved.articleRevision }, author);
		assert.equal(changed.body.createdNote.id, articleId);
		assert.ok(changed.body.createdNote.editedAt);
		assert.equal((await api('articles/show', { articleId, withBody: true }, reader)).body.article?.body, edit.body);
		assert.equal(castAsError((await api('notes/create', { article: edit }, author)).body).error.code, 'ARTICLE_CONFLICT');
		assert.deepEqual((await api('notes/replies', { noteId: launch.id }, reader)).body, []);
		assert.equal((await api('notes/show', { noteId: reply.id }, reader)).body.replyToPreviousVersion, true);
		assert.equal((await api('notes/show', { noteId: launch.id }, reader)).body.text, launch.text);
		assert.equal((await api('articles/show', { articleId, withBody: true }, reader)).body.article?.discussionId, launch.id);
		const unlinked = await api('notes/update', { noteId: launch.id, revision: 1, text: '单独引用', cw: null }, author);
		assert.equal(unlinked.body.renoteId, reference.id);
		assert.equal((await api('articles/show', { articleId, withBody: true }, reader)).body.article?.discussionId, undefined);
		assert.equal((await api('notes/delete', { noteId: launch.id }, author)).status, 204);
		assert.equal((await api('articles/show', { articleId }, reader)).status, 200);
	}, 60000);

	test('edits in place, isolates previous discussions and enforces the edit window and count', async () => {
		const post = (await api('notes/create', { text: '原帖' }, author)).body.createdNote;
		const noteId = post.id;
		const comment = (await api('notes/create', { text: '旧评论', replyId: noteId }, reader)).body.createdNote;
		const update = { noteId, revision: 0, text: '第一次修改', cw: null };
		assert.equal((await api('notes/update', update, reader)).status, 400);
		assert.equal((await api('notes/update', { ...update, text: post.text }, author)).body.revision, 0);
		const changed = await api('notes/update', update, author);
		assert.equal(changed.body.id, post.id);
		assert.equal(changed.body.createdAt, post.createdAt);
		assert.ok(changed.body.editedAt);
		assert.equal(changed.body.repliesCount, 0);
		assert.equal(castAsError((await api('notes/update', update, author)).body).error.code, 'NOTE_EDIT_CONFLICT');
		assert.equal((await api('notes/create', { text: '滞后的评论', replyId: noteId, replyRevision: 0 }, reader)).status, 400);
		const direct = await api('notes/show', { noteId: comment.id }, reader);
		assert.equal(direct.body.text, comment.text);
		assert.equal(direct.body.replyToPreviousVersion, true);
		assert.equal(direct.body.reply, null);
		assert.deepEqual((await api('notes/conversation', { noteId: comment.id }, reader)).body, []);
		const fresh = (await api('notes/create', { text: '新评论', replyId: noteId, replyRevision: 1 }, reader)).body.createdNote;
		assert.deepEqual((await api('notes/replies', { noteId }, reader)).body.map(n => n.id), [fresh.id]);
		assert.deepEqual((await api('notes/children', { noteId }, reader)).body.map(n => n.id), [fresh.id]);
		for (let revision = 1; revision <= 5; revision++) {
			const result = await api('notes/update', { ...update, revision, text: '修改' + revision }, author);
			assert.equal(result.status, revision < 5 ? 200 : 400);
		}
		const db = await initTestDb(true);
		const expired = new IdService(loadConfig()).gen(Date.now() - 3601000);
		await db.query('INSERT INTO "note" (id, "userId", visibility, text) VALUES ($1, $2, $3, $4)', [expired, author.id, 'public', '过期']);
		await db.destroy();
		assert.equal(castAsError((await api('notes/update', { ...update, noteId: expired }, author)).body).error.code, 'NOTE_EDIT_UNAVAILABLE');
	});

	test('only one concurrent editor can save a revision and stale clients cannot consume the draft', async () => {
		const { id: draftId, articleRevision } = (await api('notes/drafts/create', { article }, author)).body.createdDraft;
		assert.equal(articleRevision, 0);
		const saves = await Promise.all(['电脑', '手机'].map(body =>
			api('notes/drafts/update', { draftId, articleRevision, article: { ...article, body } }, author)));
		assert.equal(saves.filter(r => r.status === 200).length, 1);
		assert.equal(castAsError(saves.find(r => r.status !== 200)!.body).error.code, 'ARTICLE_DRAFT_CONFLICT');
		const winner = saves.find(r => r.status === 200)!.body.updatedDraft;
		assert.equal(winner.articleRevision, 1);
		for (const revision of [articleRevision, undefined]) {
			const stale = { draftId, articleRevision: revision };
			assert.equal(castAsError((await api('notes/drafts/update', { ...stale, article }, author)).body).error.code, 'ARTICLE_DRAFT_CONFLICT');
			assert.equal(castAsError((await api('notes/create', { articleDraftId: draftId, articleRevision: revision, article }, author)).body).error.code, 'ARTICLE_DRAFT_CONFLICT');
			await failedApiCall({ endpoint: 'notes/drafts/delete', parameters: stale, user: author }, {
				status: 400, code: 'ARTICLE_DRAFT_CONFLICT', id: '0d650797-145f-440d-b0cf-4e750c7b6ad1',
			});
		}
		const [restored] = (await api('notes/drafts/list', { draftId }, author)).body;
		assert.equal(restored.text, winner.text);
		assert.equal(restored.articleRevision, winner.articleRevision);
		assert.equal((await api('notes/drafts/delete', { draftId, articleRevision: restored.articleRevision }, author)).status, 204);
	});

	test('hides the cover, title and body with the note and keeps drafts on failed publish', async () => {
		const upload = await uploadFile(author);
		assert.ok(upload.body);
		const coverId = upload.body.id;
		const db = await initTestDb(true);
		const ids = new IdService(loadConfig());
		const files = db.getRepository(MiDriveFile);
		const source = await files.findOneByOrFail({ id: coverId });
		const copies = Array.from({ length: 99 }, () => ({ ...source, id: ids.gen(), accessKey: ids.gen(), thumbnailAccessKey: null, webpublicAccessKey: null }));
		await files.insert(copies);
		await db.destroy();
		const fileIds = [...copies.map(file => file.id), coverId];
		const payload = { article: { ...article, intro: '**导语** #解析 @root', body: '$[img 99]\n' + article.body, coverId, fileIds }, visibility: 'followers' as const };
		assert.equal((await api('notes/create', { article: { ...article, fileIds: [...fileIds, 'extra'] } }, author)).status, 400);
		assert.equal((await api('notes/create', { fileIds }, author)).status, 400);
		const { id: draftId, articleRevision } = (await api('notes/drafts/create', payload, author)).body.createdDraft;
		const unavailable = await api('notes/create', { article, articleDraftId: draftId, articleRevision }, reader);
		assert.equal(castAsError(unavailable.body).error.code, 'ARTICLE_DRAFT_UNAVAILABLE');
		const failed = await api('notes/create', { article: { ...article, coverId }, articleDraftId: draftId, articleRevision }, author);
		assert.equal(castAsError(failed.body).error.code, 'INVALID_ARTICLE');
		assert.equal((await api('notes/drafts/list', { draftId }, author)).body.length, 1);
		const publish = await api('notes/create', { ...payload, articleDraftId: draftId, articleRevision }, author);
		assert.equal(publish.status, 200);
		const articleId = publish.body.createdNote.id;
		const own = await api('articles/show', { articleId, withBody: true }, author);
		assert.equal(own.body.article?.coverId, coverId);
		assert.equal(own.body.article?.intro, undefined);
		assert.equal(own.body.mentions, undefined);
		assert.equal(own.body.tags, undefined);
		assert.deepEqual(publish.body.createdNote.fileIds, [coverId]);
		assert.deepEqual(own.body.files?.map(file => file.id), fileIds);
		assert.equal(own.body.article?.body, payload.article.body);
		const hidden = await api('articles/show', { articleId, withBody: true }, reader);
		assert.equal(castAsError(hidden.body).error.code, 'NO_SUCH_ARTICLE');
		assert.equal((await api('articles/show', { articleId }, reader)).status, 400);
		assert.ok(!(await api('users/notes', { userId: author.id, withArticlesOnly: true }, reader)).body.some(n => n.id === articleId));
		assert.equal((await api('articles/delete', { articleId, revision: 0 }, reader)).status, 400);
		assert.equal((await api('articles/delete', { articleId, revision: 0 }, author)).status, 204);
		assert.equal((await api('articles/show', { articleId, withBody: true }, author)).status, 400);
	}, 30000);

	test('retains note limits and rejects malformed, mixed or oversized articles', async () => {
		const text = '字'.repeat(MAX_NOTE_TEXT_LENGTH + 1);
		assert.equal((await api('notes/create', { text }, author)).status, 400);
		assert.equal((await api('notes/drafts/create', { text }, author)).status, 400);
		for (const invalid of [
			{ ...article, body: '  ' },
			{ ...article, title: '\n' },
			{ ...article, title: '题'.repeat(101) },
			{ ...article, body: '文'.repeat(MAX_ARTICLE_TEXT_LENGTH + 1) },
		]) {
			assert.equal((await api('notes/create', { article: invalid }, author)).status, 400);
		}
		assert.equal((await api('notes/create', { article, text: 'duplicate' }, author)).status, 400);
		assert.equal((await api('notes/create', { article, replyId: author.id }, author)).status, 400);
		assert.equal((await api('notes/drafts/create', { article, isActuallyScheduled: true, scheduledAt: Date.now() + 60000 }, author)).status, 400);
		const ordinary = await api('notes/drafts/create', { text: '普通草稿' }, author);
		assert.equal((await api('notes/drafts/update', { draftId: ordinary.body.createdDraft.id, article }, author)).status, 400);
	});
});

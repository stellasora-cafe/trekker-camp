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
		await api('notes/create', { text: '普通帖子' }, author);
		const articles = await api('users/notes', { userId: author.id, withArticlesOnly: true }, reader);
		assert.deepEqual(articles.body.map(n => n.id), [note.id]);
		assert.equal(articles.body[0].article?.body, undefined);
		assert.equal((await api('notes/show', { noteId: note.id }, reader)).body.article?.body, undefined);
		const full = await api('notes/show', { noteId: note.id, withArticleBody: true }, reader);
		assert.equal(full.body.article?.body, body);
		assert.deepEqual(full.body.tags, ['星塔旅人']);
		const reply = await api('notes/create', { text: '读完啦', replyId: note.id }, reader);
		assert.equal(reply.body.createdNote.reply?.article?.title, article.title);
		assert.equal(reply.body.createdNote.reply?.article?.body, undefined);
	}, 60000);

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
		const noteId = publish.body.createdNote.id;
		const own = await api('notes/show', { noteId, withArticleBody: true }, author);
		assert.equal(own.body.article?.coverId, coverId);
		assert.equal(own.body.article?.intro, payload.article.intro);
		assert.equal(own.body.text, '导语 #解析 @root');
		assert.deepEqual(publish.body.createdNote.fileIds, [coverId]);
		assert.deepEqual(own.body.files?.map(file => file.id), fileIds);
		assert.equal(own.body.article?.body, payload.article.body);
		const hidden = await api('notes/show', { noteId, withArticleBody: true }, reader);
		assert.equal(hidden.body.isHidden, true);
		assert.equal(hidden.body.article, undefined);
		assert.equal(hidden.body.text, null);
		assert.equal(hidden.body.tags, undefined);
		assert.equal(hidden.body.mentions, undefined);
		assert.deepEqual(hidden.body.files, []);
		assert.ok(!(await api('users/notes', { userId: author.id, withArticlesOnly: true }, reader)).body.some(n => n.id === noteId));
		const deleted = await api('notes/delete', { noteId }, author);
		assert.equal(deleted.status, 204);
		assert.equal((await api('notes/show', { noteId, withArticleBody: true }, author)).status, 400);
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

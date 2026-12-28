/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { url } from '@@/js/config.js';
import MkSharePanel from '@/components/MkSharePanel.vue';
import { i18n } from '@/i18n.js';
import { publicPreview } from '@/utility/share-preview.js';
import { gameProfileShareTitle } from '@/utility/game-profile-link.js';

const mocks = vi.hoisted(() => ({ api: vi.fn(), post: vi.fn(), toast: vi.fn(), draw: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.api }));
vi.mock('@/os.js', () => ({ post: mocks.post, toast: mocks.toast }));
vi.mock('@/utility/share-poster.js', async importOriginal => ({
	...await importOriginal<typeof import('@/utility/share-poster.js')>(),
	renderSharePoster: mocks.draw,
}));

const target = { kind: 'note', noteId: 'abc' } as const;
const note = { id: 'abc', visibility: 'public', user: { username: 'Nova', host: null }, text: 'Visible' };
const t = i18n.ts._gameProfile;
const cardId = 'a'.repeat(32);
const profile = url + '/game-profile/guest/' + cardId;
const linked = { ...note, text: gameProfileShareTitle() + '\n' + profile };
const card = { id: cardId, active: true, region: 'cn', uid: 'hidden-id', profile: { nickname: 'Traveller', level: 52, signature: 'A sign' } };

beforeEach(() => {
	mocks.api.mockReset();
	mocks.post.mockClear();
	mocks.draw.mockReset().mockResolvedValue(new Blob(['jpg'], { type: 'image/jpeg' }));
	vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('shared panel', () => {
	test('uses a guest-only summary and refuses to save the old image after a linked profile becomes private', async () => {
		const download = vi.spyOn(HTMLAnchorElement.prototype, 'click');
		mocks.api.mockResolvedValueOnce(linked).mockResolvedValueOnce({ profiles: [card] })
			.mockResolvedValueOnce(linked).mockResolvedValueOnce({ profiles: [] })
			.mockResolvedValueOnce(linked).mockResolvedValueOnce({ profiles: [] });
		const view = render(MkSharePanel, { props: { target } });
		await view.findByRole('img', { name: /Traveller/ });
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/show', {
			userId: 'guest', cardId, audience: 'public', summary: true,
		}, null, expect.anything(), 'network-only');
		const model = mocks.draw.mock.calls[0][0];
		expect(model.text).toBeUndefined();
		expect(model.gameProfile.view).toMatchObject({ region: t.region.cn, nickname: 'Traveller', level: 52, description: 'A sign' });
		expect(JSON.stringify(model)).not.toContain(card.uid);
		await fireEvent.click(view.getByText(i18n.ts._desktop.saveImage));
		await waitFor(() => expect(mocks.draw).toHaveBeenCalledTimes(2));
		expect(download).not.toHaveBeenCalled();
		expect(mocks.draw.mock.calls[1][0].gameProfile.view).toBeUndefined();
		expect(view.getByRole('img').getAttribute('alt')).toContain(t.unavailable);
	});

	test('preserves captions while rejecting mismatched, archived and management profiles', async () => {
		for (const other of [{ ...card, id: 'other' }, { ...card, active: false }, { ...card, revision: 1 }, { ...card, visibility: {} }]) {
			mocks.api.mockResolvedValueOnce({ ...note, text: '**Caption**\n' + profile }).mockResolvedValueOnce({ profiles: [other] });
			const model = await publicPreview(target, new AbortController().signal);
			expect(model?.runs).toEqual([{ bold: true, text: 'Caption' }]);
			expect(model?.gameProfile?.link.cardId).toBe(cardId);
			expect(model?.gameProfile?.view).toBeUndefined();
			expect(JSON.stringify(model)).not.toContain(card.profile.nickname);
		}
	});

	test('never looks up hidden, silent, quoted, code or external profile links', async () => {
		for (const fields of [
			{ ...linked, cw: 'Warning' }, { ...linked, cw: profile }, { ...linked, visibility: 'followers' },
			{ ...note, renote: linked }, { ...note, text: '`' + profile + '`' }, { ...note, text: '?[silent](' + profile + ')' },
			{ ...note, text: '$[blur ' + profile + ']' }, { ...note, text: profile.replace(url, 'https://example.org') },
		]) {
			mocks.api.mockResolvedValueOnce(fields);
			const model = await publicPreview(target, new AbortController().signal);
			expect(model?.gameProfile).toBeUndefined();
		}
		expect(mocks.api.mock.calls.every(([name]) => name === 'notes/show')).toBe(true);
	});

	test('a failed card lookup preserves the post without suggesting that the owner removed the card', async () => {
		mocks.api.mockResolvedValueOnce(linked).mockRejectedValueOnce(new Error('offline'));
		const view = render(MkSharePanel, { props: { target } });
		const img = await view.findByRole('img');
		expect(img.getAttribute('alt')).toContain(t.failed);
		expect(img.getAttribute('alt')).not.toContain(t.unavailable);
		expect(mocks.draw.mock.calls[0][0].gameProfile.view).toBeUndefined();
	});

	test('shares a standalone article via the public excerpt and the reader link', async () => {
		const article = { ...note, article: { title: 'A trip', intro: 'Excerpt' } };
		mocks.api.mockResolvedValue(article);
		const view = render(MkSharePanel, { props: { target: { kind: 'article', articleId: article.id } } });
		await view.findByRole('img');
		const link = url + '/articles/read/abc';
		expect(mocks.api).toHaveBeenCalledWith('articles/show', { articleId: article.id }, null, expect.anything(), 'network-only');
		expect(mocks.draw).toHaveBeenCalledWith(expect.objectContaining({ kind: 'note', title: 'A trip', text: 'Excerpt', url: link }));
		await fireEvent.click(view.getByText(t.compose));
		expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ articleShareId: article.id, initialText: expect.stringContaining(link) }));
		expect(mocks.post.mock.calls[0][0].initialText).not.toContain('Excerpt');
	});

	test('rejects hidden, missing or mismatched articles in a guest preview', async () => {
		const item = { kind: 'article', articleId: note.id } as const;
		for (const data of [note, { ...note, article: {}, isHidden: true }, { ...note, article: {}, id: 'other' }]) {
			mocks.api.mockResolvedValueOnce(data);
			expect(await publicPreview(item, new AbortController().signal)).toBeNull();
		}
	});

	test('uses a fresh guest view and opens a link draft without the body', async () => {
		mocks.api.mockResolvedValue(note);
		const view = render(MkSharePanel, { props: { target } });
		await view.findByRole('img');
		expect(mocks.api).toHaveBeenCalledWith('notes/show', { noteId: 'abc' }, null, expect.anything(), 'network-only');
		await fireEvent.click(view.getByText(t.compose));
		const draft = mocks.post.mock.calls[0][0];
		expect(draft.initialText).toContain(url + '/notes/abc');
		expect(draft.initialText).not.toContain(note.text);
		expect(draft.initialLocalOnly).toBe(true);
		view.unmount();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
	});

	test('saves the verified preview as a JPG without rendering it a second time', async () => {
		const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
		mocks.api.mockResolvedValue(note);
		const view = render(MkSharePanel, { props: { target } });
		const image = await view.findByRole('img');
		await fireEvent.click(view.getByRole('button', { name: i18n.ts._desktop.saveImage }));
		await waitFor(() => expect(download).toHaveBeenCalledOnce());
		expect(download.mock.contexts[0]).toMatchObject({ href: image.getAttribute('src'), download: 'trekker-camp.jpg' });
		expect(mocks.draw).toHaveBeenCalledOnce();
		expect(mocks.api).toHaveBeenCalledTimes(2);
	});

	test('never downloads a stale preview after visibility changes', async () => {
		const download = vi.spyOn(HTMLAnchorElement.prototype, 'click');
		mocks.api.mockResolvedValueOnce(note).mockResolvedValue({ ...note, isHidden: true });
		const view = render(MkSharePanel, { props: { target } });
		await view.findByRole('img');
		await fireEvent.click(view.getByText(i18n.ts._desktop.saveImage));
		await view.findByText(i18n.ts._qr.linkOnly);
		expect(download).not.toHaveBeenCalled();
		expect(view.queryByRole('img')).toBeNull();
		expect(mocks.draw).toHaveBeenCalledOnce();
		expect(view.container.querySelector('input')?.value).toBe(url + '/notes/abc');
		expect(view.getByText(i18n.ts._desktop.saveImage).hasAttribute('disabled')).toBe(true);
	});

	test('can retry a failed guest lookup but never renders a different post', async () => {
		mocks.api.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ ...note, id: 'wrong' }).mockResolvedValueOnce(note);
		const view = render(MkSharePanel, { props: { target } });
		await fireEvent.click(await view.findByText(i18n.ts.retry));
		await fireEvent.click(await view.findByText(i18n.ts.retry));
		await view.findByRole('img');
		expect(mocks.draw).toHaveBeenCalledOnce();
	});

	test('private clips, sensitive galleries and tagged attachments stay out of the image', async () => {
		const signal = new AbortController().signal;
		mocks.api.mockResolvedValueOnce({ id: 'one', isPublic: false, name: 'Hidden' });
		expect(await publicPreview({ kind: 'clip', id: 'one' }, signal)).toBeNull();
		const gallery = { id: 'two', title: 'Photo', description: 'Description', files: [{ type: 'image/png', isSensitive: true, url: 'sensitive.png' }] };
		mocks.api.mockResolvedValueOnce({ ...gallery, isSensitive: true }).mockResolvedValueOnce(gallery);
		const item = { kind: 'gallery', id: 'two' } as const;
		expect(await publicPreview(item, signal)).toEqual({ kind: 'gallery', title: 'Photo', url: url + '/gallery/two' });
		expect((await publicPreview(item, signal))?.image).toBeUndefined();
	});
});

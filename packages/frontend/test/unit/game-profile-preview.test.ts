/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { url } from '@@/js/config.js';
import MkGameProfilePreview from '@/components/MkGameProfilePreview.vue';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import { prefer } from '@/preferences.js';
import { articleUrl, notePreview } from '@/utility/article-link.js';
import { gameProfileShareTitle, linkedGameProfile } from '@/utility/game-profile-link.js';

const api = vi.hoisted(() => vi.fn());
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: api }));
vi.mock('@/instance.js', () => ({ instance: { enableUrlPreview: true } }));

const cardId = 'a'.repeat(32);
const path = '/game-profile/abc123/' + cardId;
const href = url + path;
const link = { userId: 'abc123', cardId, path };
const t = i18n.ts._gameProfile;
const profile = {
	id: cardId, active: true, primary: true, region: 'cn', uid: '123456789',
	profile: { nickname: 'Nova', level: 80, signature: 'A signature', avatarId: 7, frameId: 8, showSkinId: 9 },
};

describe('game profile links in notes', () => {
	test.each([true, false])('replaces only a standalone share and preserves the destination (parseAll=%s)', parseAll => {
		for (const text of [href, gameProfileShareTitle() + '\n' + href]) {
			expect(notePreview(text, parseAll)).toMatchObject({ displayText: '', parsed: null, gameProfile: link, urls: [] });
		}
		const suffix = '/?source=share#profile';
		const preview = notePreview('Hello\n' + href + suffix, parseAll);
		expect(preview.gameProfile).toEqual({ ...link, path: path + suffix });
		expect(preview.parsed).toEqual([{ type: 'text', props: { text: 'Hello' } }]);
	});

	test('retains inline text and article previews without sending local cards to the URL scraper', () => {
		const external = 'https://example.com/page';
		const text = 'See [' + t.title + '](' + href + ') ' + external;
		expect(notePreview(text + '\n' + articleUrl('article1'))).toMatchObject({
			displayText: text, gameProfile: link, articleId: 'article1', urls: [external],
		});
		const second = href.replace(cardId, 'b'.repeat(32));
		expect(notePreview(href + '\n' + second)).toMatchObject({
			displayText: href, gameProfile: { cardId: 'b'.repeat(32) }, urls: [],
		});
	});

	test('leaves code, silent links, lookalike hosts and invalid paths alone', () => {
		for (const text of ['\x60' + href + '\x60', '?[x](' + href + ')', 'https://example.org' + path, href + 'x', href + '/extra', href.replace('abc123', 'a%2Fb')]) {
			expect(notePreview(text)).toMatchObject({ displayText: text, gameProfile: null });
		}
		expect(linkedGameProfile(url + '.example.com' + path)).toBeNull();
	});
});

function mountPreview() {
	return render(MkGameProfilePreview, {
		props: { link },
		global: { stubs: { MkA: { props: ['to'], template: '<a :href="to"><slot/></a>' } } },
	});
}

describe('game profile note preview', () => {
	beforeEach(() => {
		api.mockReset().mockResolvedValue({ profiles: [profile] });
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
			ok: true, json: async () => ({ avatars: { 7: 'avatar.png' }, frames: { 8: 'frame.png' }, cards: { 9: 'scene.png' } }),
		}));
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		instance.enableUrlPreview = true;
		prefer.r.dataSaver.value.urlPreviewThumbnail = false;
		prefer.r.dataSaver.value.disableUrlPreview = false;
	});

	test('requests a fresh public summary and keeps the UID out of the card even when public', async () => {
		const screen = mountPreview();
		await screen.findByText('Nova');
		expect(api).toHaveBeenCalledWith('game-profiles/show', {
			userId: link.userId, cardId, audience: 'public', summary: true,
		}, undefined, expect.anything(), 'network-only');
		expect(screen.getByRole('link').getAttribute('href')).toBe(path);
		expect(screen.container.innerHTML).not.toContain(profile.uid);
		expect(screen.getByText(t.region.cn)).toBeTruthy();
		expect(screen.getByText('Lv.80')).toBeTruthy();
		expect(screen.getByText('A signature')).toBeTruthy();
		await waitFor(() => expect(screen.container.querySelectorAll('img')).toHaveLength(3));
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch).toHaveBeenCalledWith('/client-assets/camp/profiles/v1/cn.json', expect.anything());
		await fireEvent.error(screen.container.querySelector('img[src$="avatar.png"]')!);
		expect(screen.container.querySelectorAll('img')).toHaveLength(1);
		expect(screen.getByText('Nova')).toBeTruthy();
	});

	test('rejects hidden, archived, empty, mismatched and management views', async () => {
		for (const profiles of [[], [{ ...profile, active: false }], [{ id: cardId, active: true }], [{ ...profile, id: 'other' }], [{ ...profile, revision: 2 }], [{ ...profile, visibility: {} }]]) {
			api.mockResolvedValueOnce({ profiles });
			const screen = mountPreview();
			await screen.findByText(t.unavailable);
			expect(screen.queryByText('Nova')).toBeNull();
			expect(screen.getByRole('link').getAttribute('href')).toBe(path);
			cleanup();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	test('labels records-only shares without requesting history or revealing the UID', async () => {
		api.mockResolvedValueOnce({ profiles: [{ ...profile, profile: undefined, available: ['history'] }] });
		const screen = mountPreview();
		await screen.findByText(t.field.history);
		expect(screen.container.innerHTML).not.toContain(profile.uid);
		expect(api).toHaveBeenCalledTimes(1);
		expect(fetch).not.toHaveBeenCalled();
	});

	test('handles a failed request or missing region artwork without a broken link', async () => {
		api.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ profiles: [{ ...profile, region: 'jp' }] });
		vi.mocked(fetch).mockRejectedValueOnce(new Error('no manifest'));
		const screen = mountPreview();
		await screen.findByText(t.failed);
		expect(screen.getByRole('link').getAttribute('href')).toBe(path);
		await screen.rerender({ link: { ...link, userId: 'other', path: path.replace('abc123', 'other') } });
		await screen.findByText('Nova');
		expect(screen.container.querySelector('img')).toBeNull();
	});

	test('does not replace a new card with a late response from a previous link', async () => {
		const pending = Promise.withResolvers<{ profiles: typeof profile[] }>();
		api.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ profiles: [] });
		const screen = mountPreview();
		await screen.rerender({ link: linkedGameProfile(href.replace(cardId, 'b'.repeat(32)))! });
		await screen.findByText(t.unavailable);
		expect(api.mock.calls[0][3].aborted).toBe(true);
		pending.resolve({ profiles: [profile] });
		await pending.promise;
		expect(screen.queryByText('Nova')).toBeNull();
	});

	test('respects disabled previews and reduced data usage', async () => {
		prefer.r.dataSaver.value.disableUrlPreview = true;
		const screen = mountPreview();
		expect(screen.getByRole('link').getAttribute('href')).toBe(path);
		expect(api).not.toHaveBeenCalled();
		prefer.r.dataSaver.value.urlPreviewThumbnail = true;
		prefer.r.dataSaver.value.disableUrlPreview = false;
		await screen.findByText('Nova');
		expect(fetch).not.toHaveBeenCalled();
		expect(screen.container.querySelector('img')).toBeNull();
	});
});

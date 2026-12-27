/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import locales from 'i18n';
import type { Artwork, Card, Visibility } from '@/pages/user/game-profile.js';
import { asset, fields, portrait } from '@/pages/user/game-profile.js';
import GameProfiles from '@/pages/user/game-profiles.vue';
import GameProfileShare from '@/pages/user/game-profile-share.vue';
import { i18n } from '@/i18n.js';

const mocks = vi.hoisted(() => ({
	api: vi.fn(), post: vi.fn(), confirm: vi.fn(), render: vi.fn(), toast: vi.fn(),
}));
vi.mock('@/i.js', () => ({ $i: { id: 'owner' } }));
vi.mock('@/os.js', () => ({ post: mocks.post, confirm: mocks.confirm, toast: mocks.toast }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.api }));
vi.mock('@/pages/user/game-profile-poster.js', () => ({ renderPoster: mocks.render }));

const t = i18n.ts._gameProfile;
const profile: Card = {
	id: 'a'.repeat(32), active: true, primary: true, available: [], region: 'cn',
	profile: { nickname: 'Test', titlePrefix: 9, titleSuffix: 2, avatarId: 15603, level: 51,
		members: [{ id: 166, skinId: 16602 }, { id: 0 }, { id: 156, skinId: 15603 }],
		titles: [{ id: 112166, level: 21 }, { id: 0 }, { id: 11215667 }],
	},
};
const owner: Card = {
	...profile, uid: '123456', revision: 3, available: ['history', 'affinity'],
	visibility: Object.fromEntries(fields.map(k => [k, 'private'])) as Visibility,
};
const art: Artwork = {
	avatars: { 15603: 'avatar.png' },
	cards: { 15603: 'tea.png', 16602: 'christmas.png' },
	epithets: { 9: 'A', 2: 'B' },
	stars: { 0: 'empty.png', 1: 'filled.png' },
	titles: {
		112166: { name: 'One', levels: [{ level: 20, long: 'base.png' }, { level: 21, long: 'next.png' }] },
		112156: { name: 'Two', levels: [{ level: 65, short: 'mini.png', starIcons: [1, 0] }, { level: 68, short: 'max.png', starIcons: [1, 1] }] },
	},
};

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(art) }));
	mocks.confirm.mockResolvedValue({ canceled: true });
	mocks.render.mockResolvedValue(new Blob(['image'], { type: 'image/jpeg' }));
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('game profile artwork and privacy', () => {
	test('respects appearance IDs, slot order, packed tiers and hidden fields', () => {
		const view = portrait(owner, art, true);
		expect(view.uid).toBeUndefined();
		expect(view.appellation).toBe('AB');
		expect(portrait({ ...owner, region: 'intl' }, art).appellation).toBe('A B');
		expect(portrait({ ...owner, region: 'kr' }, art).appellation).toBe('A B');
		expect(view.titles.map(b => b.slot)).toEqual([0, 2]);
		expect(view.titles.map(b => b.url)).toEqual([asset('next.png'), asset('mini.png')]);
		expect(view.titles[1].hearts).toEqual([asset('filled.png'), asset('empty.png')]);
		expect(view.members.map(m => m?.image)).toEqual([asset('christmas.png'), undefined, asset('tea.png')]);
		expect(view.members[1]).toBeNull();
		expect(portrait(profile, {}).titles.map(b => b.label)).toHaveLength(2);
		expect(asset('https://example.invalid/asset.png')).toBeUndefined();
		expect(asset('../other.png')).toBeUndefined();
	});

	test('embeds the game section in its parent, keeps the standalone panel and shows only public fields to visitors', async () => {
		mocks.api.mockResolvedValue({ profiles: [profile] });
		const screen = render(GameProfiles, { props: { userId: 'other' } });
		await screen.findByText(t.game);
		expect(screen.container.querySelector('._panel')).toBeNull();
		const credit = screen.getByRole('link', { name: t.syncSource });
		expect(credit.getAttribute('href')).toBe('https://www.stellasora.cafe/noyabox/');
		expect(credit.getAttribute('rel')).toContain('noreferrer');
		expect(screen.queryByText(t.privacy)).toBeNull();
		expect(screen.container.innerHTML).not.toContain('123456');
		await fireEvent.error(credit.querySelector('img')!);
		expect(credit.querySelector('img')).toBeNull();
		expect(credit.textContent).toContain(t.syncSource);
		await screen.rerender({ userId: 'other', cardId: profile.id });
		await screen.findByText('Test');
		expect(screen.container.querySelector('._panel')).toBeTruthy();
	});

	test('only offers the connection link on the owner’s empty profile', async () => {
		mocks.api.mockResolvedValue({ profiles: [] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await screen.findByText(t.connect);
		expect(screen.getByRole('link', { name: t.toolbox }).getAttribute('href')).toBe('https://www.stellasora.cafe/noyabox/');
		await screen.rerender({ userId: 'other' });
		await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
		expect(screen.container.querySelector('section')).toBeNull();
	});

	test('uses the primary profile, then changes selection without showing another card in preview', async () => {
		const other = { ...owner, id: 'b'.repeat(32), primary: false, uid: '555999', profile: { nickname: 'Other' } };
		mocks.api.mockResolvedValueOnce({ profiles: [other, owner] }).mockResolvedValue({ profiles: [profile] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await screen.findByText('Test');
		const select = screen.getByLabelText(t.account);
		await fireEvent.update(select, other.id);
		await screen.findByText('Other');
		await fireEvent.update(select, owner.id);
		await fireEvent.click(screen.getByText(t.privacy));
		await fireEvent.click(screen.getByText(t.previewPublic));
		await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
		await screen.findByText('Test');
		expect(screen.container.innerHTML).not.toMatch(/123456|555999|Other/);
		expect(screen.queryByText(t.field.history)).toBeNull();
		expect(mocks.api.mock.calls[1][1]).toMatchObject({ cardId: profile.id, audience: 'public', summary: true });
	});

	test('applies selected visibility only after saving, canceled unlink and delete do not issue writes', async () => {
		mocks.api.mockResolvedValue({ profiles: [owner] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		await fireEvent.update(screen.getByLabelText(t.field.card), 'public');
		await fireEvent.update(screen.getByLabelText(t.field.uid), 'followers');
		await fireEvent.click(screen.getByText(t.unbind));
		expect(mocks.confirm).toHaveBeenCalledOnce();
		expect(mocks.api).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByText(i18n.ts.save));
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/update', {
			id: owner.id, revision: 3, visibility: { ...owner.visibility, card: 'public', uid: 'followers' },
		});
		cleanup();
		mocks.api.mockResolvedValue({ profiles: [{ ...owner, active: false }] });
		const archive = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await archive.findByText(t.deleteCloud));
		expect(mocks.confirm).toHaveBeenCalledTimes(2);
		expect(mocks.api.mock.calls.some(([name]) => name === 'game-profiles/delete')).toBe(false);
	});

	test('keeps an unlinked account as a private archive until its separate delete action', async () => {
		mocks.api
			.mockResolvedValueOnce({ profiles: [owner] })
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ profiles: [{ ...owner, active: false, revision: 4 }] })
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ profiles: [] });
		mocks.confirm.mockResolvedValue({ canceled: false });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		await fireEvent.click(screen.getByText(t.unbind));
		await screen.findByText(t.archiveHint);
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/unbind', { id: owner.id, revision: 3 });
		expect(screen.queryByText(i18n.ts.share)).toBeNull();
		await fireEvent.click(screen.getByText(t.deleteCloud));
		await screen.findByText(t.connect);
		expect(mocks.confirm).toHaveBeenCalledTimes(2);
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/delete', { id: owner.id, revision: 4 });
	});

	test('does not reveal another card when a direct link goes private', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ ...profile, id: 'other' }] });
		const screen = render(GameProfiles, { props: { userId: 'visitor', cardId: profile.id } });
		await screen.findByText(t.unavailable);
		expect(screen.container.textContent).not.toContain('Test');
	});

	test('shares from an anonymous response, masks the UID by default and opens a draft without uploading', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ ...profile, uid: '123456' }] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true } });
		await screen.findByText(t.compose);
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/show', {
			userId: 'owner', cardId: owner.id, audience: 'public', summary: true,
		}, null, expect.anything(), 'network-only');
		expect(mocks.render.mock.calls[0][0].uid).toBeUndefined();
		await fireEvent.click(screen.getByLabelText(t.maskUid));
		expect(mocks.render.mock.calls.at(-1)?.[0].uid).toBe(owner.uid);
		await fireEvent.click(screen.getByText(t.compose));
		const draft = mocks.post.mock.calls[0][0].initialText;
		expect(draft).toContain(i18n.ts._aboutCamp.name);
		expect(draft).toContain('/game-profile/owner/' + owner.id);
		expect(draft).not.toContain('123456');
		expect(mocks.api).toHaveBeenCalledTimes(1);
	});

	test('drops the image when privacy changes between preview and export', async () => {
		mocks.api.mockResolvedValueOnce({ profiles: [profile] }).mockResolvedValue({ profiles: [] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true } });
		await screen.findByAltText(t.sharePreview);
		await fireEvent.click(screen.getByText(i18n.ts._desktop.saveImage));
		await screen.findByText(t.sharePrivate);
		expect(screen.queryByAltText(t.sharePreview)).toBeNull();
		expect(mocks.api.mock.calls[1]).toEqual(['game-profiles/show', {
			userId: 'owner', cardId: owner.id, audience: 'public', summary: true,
		}, null, undefined, 'network-only']);
		expect(mocks.toast).toHaveBeenCalledWith(t.changed);
	});

	test('refuses to export an owner view accidentally returned to an anonymous query', async () => {
		mocks.api.mockResolvedValue({ profiles: [owner] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true } });
		await screen.findByText(t.sharePrivate);
		expect(screen.queryByText(i18n.ts._desktop.saveImage)).toBeNull();
		expect(mocks.render).not.toHaveBeenCalled();
	});

	test('publishes localized controls and consent scopes in all three languages', () => {
		for (const lang of ['zh-CN', 'zh-TW', 'ja-JP']) {
			expect(Object.keys(locales[lang]._gameProfile.field).sort()).toEqual([...fields].sort());
			expect(locales[lang]._permissions['write:game-profiles']).toBeTruthy();
			expect(locales[lang]._permissions['read:game-profiles']).toBeTruthy();
			expect(locales[lang]._gameProfile.syncSource).toBeTruthy();
			expect(locales[lang]._gameProfile.toolbox).toContain('NoyaBox');
		}
		expect(locales['zh-TW']._gameProfile.title).toBe('遊戲資料卡');
		expect(locales['ja-JP']._gameProfile.title).toBe('ゲームプロフィール');
	});
});

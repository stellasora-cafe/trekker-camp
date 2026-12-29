/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import locales from 'i18n';
import type { Artwork, Card, Visibility } from '@/pages/user/game-profile.js';
import { asset, basicFields, extraFields, fields, portrait, withBasicVisibility } from '@/pages/user/game-profile.js';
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

	test('the history entry opens lazily and excludes three-star and unknown item details in both filters', async () => {
		const summary = { ...owner, stats: { total: 5, pools: [{ category: 1, count: 5 }] } };
		const history = [{ category: 1, gid: 10110, time: 1768421400, ids: [211001, 110, 999, 103, 800001] }];
		mocks.api.mockResolvedValueOnce({ profiles: [summary] }).mockResolvedValue({ profiles: [{ ...summary, history }] });
		const screen = render(GameProfiles, { props: { userId: 'owner', cardId: owner.id } });
		const entry = await screen.findByRole('button', { name: t.field.history });
		expect(mocks.api).toHaveBeenCalledTimes(1);
		await fireEvent.click(entry);
		await screen.findByText(t.draws.makeImage);
		expect(screen.getByText(t.draws.unknownRarity).textContent).toContain('1');
		expect(screen.getByRole('region', { name: t.pulls }).querySelector('p')).toBeNull();
		expect(screen.container.textContent).toContain('#110');
		expect(screen.container.textContent).not.toMatch(/211001|#999|800001|#103/);
		await fireEvent.click(screen.getByRole('button', { name: /^4★/ }));
		expect(screen.container.textContent).toContain('#103');
		expect(screen.container.textContent).not.toMatch(/211001|#999|800001/);
		expect(mocks.post).not.toHaveBeenCalled();
	});

	test('statistics never fetch private draws and visitors cannot export a history-only card', async () => {
		const summary = { ...profile, stats: { total: 3, pools: [{ category: 1, count: 3 }] } };
		mocks.api.mockResolvedValueOnce({ profiles: [summary] });
		const screen = render(GameProfiles, { props: { userId: 'other' } });
		await fireEvent.click(await screen.findByRole('button', { name: /抽卡统计/ }));
		await screen.findByText(t.draws.limitedTravelers);
		expect(screen.queryByText(t.field.history)).toBeNull();
		expect(mocks.api).toHaveBeenCalledTimes(1);
		const visible = { ...profile, available: ['history'], history: [{ category: 1, gid: 10110, time: 1768421400, ids: [110] }] };
		mocks.api.mockResolvedValue({ profiles: [visible] });
		await screen.rerender({ userId: 'other', cardId: profile.id });
		await fireEvent.click(await screen.findByRole('button', { name: t.field.history }));
		await screen.findByText('3★');
		expect(screen.queryByText(t.draws.makeImage)).toBeNull();
		expect(screen.queryByText(t.draws.allPulls)).toBeNull();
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
		expect(screen.queryAllByRole('combobox')).toHaveLength(0);
		await fireEvent.click(screen.getByRole('button', { name: i18n.ts.public }));
		expect(screen.queryAllByRole('combobox')).toHaveLength(0);
		await fireEvent.click(screen.getByText(t.customize));
		await waitFor(() => expect(screen.getAllByRole('combobox')).toHaveLength(14));
		await fireEvent.update(screen.getByRole('combobox', { name: t.field.uid }), 'followers');
		await fireEvent.click(screen.getByText(t.unbind));
		expect(mocks.confirm).toHaveBeenCalledOnce();
		expect(mocks.api).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByText(i18n.ts.save));
		expect(mocks.api).toHaveBeenCalledWith('game-profiles/update', {
			id: owner.id, revision: 3, visibility: {
				card: 'public', uid: 'followers', region: 'public', nickname: 'public', avatarId: 'public',
				level: 'public', appellation: 'public', signature: 'public', titles: 'public', members: 'public',
			},
		});
		cleanup();
		mocks.api.mockResolvedValue({ profiles: [{ ...owner, active: false }] });
		const archive = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await archive.findByText(t.deleteCloud));
		expect(mocks.confirm).toHaveBeenCalledTimes(2);
		expect(mocks.api.mock.calls.some(([name]) => name === 'game-profiles/delete')).toBe(false);
	});

	test('uses one scope for basic information and never opens dormant private records', () => {
		expect(['card', ...basicFields, ...extraFields].sort()).toEqual([...fields].sort());
		const dormant = { ...owner.visibility!, uid: 'public' as const, history: 'public' as const };
		const opened = withBasicVisibility(dormant, 'public');
		for (const key of basicFields) expect(opened[key]).toBe('public');
		for (const key of extraFields) expect(opened[key]).toBe('private');
		expect(withBasicVisibility({ ...dormant, card: 'followers' }, 'public').uid).toBe('followers');
		expect(withBasicVisibility(opened, 'private')).toEqual(owner.visibility);
		expect(dormant.uid).toBe('public');
	});

	test('repairs an empty public card via a draft and refreshes the correct anonymous preview after save', async () => {
		const empty = { id: owner.id, active: true, primary: true, available: [] };
		const legacy = { ...owner, visibility: { ...owner.visibility!, card: 'public' } };
		const other = { ...owner, id: 'b'.repeat(32), primary: false, uid: '7654321' };
		mocks.api.mockResolvedValueOnce({ profiles: [legacy, other] })
			.mockResolvedValueOnce({ profiles: [empty] })
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ profiles: [other, legacy] })
			.mockResolvedValueOnce({ profiles: [profile] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(i18n.ts.share));
		await fireEvent.click(await screen.findByText(t.publishBasic));
		expect(screen.getByRole('button', { name: i18n.ts.public }).getAttribute('aria-pressed')).toBe('true');
		expect((screen.getByRole('checkbox', { name: t.field.uid }) as HTMLInputElement).checked).toBe(false);
		expect(mocks.api).toHaveBeenCalledTimes(2);
		expect(mocks.render).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByText(t.saveAndShare));
		await screen.findByAltText(t.sharePreview);
		expect(mocks.api.mock.calls[2]).toEqual(['game-profiles/update', {
			id: owner.id, revision: 3, visibility: Object.fromEntries(basicFields.map(k => [k, 'public'])),
		}]);
		expect(mocks.api.mock.calls[4][1]).toMatchObject({ audience: 'public', cardId: owner.id });
		expect(mocks.api.mock.calls[4][2]).toBeNull();
		expect(mocks.render.mock.calls[0][0].nickname).toBe('Test');
		expect(mocks.render.mock.calls[0][0].uid).toBeUndefined();
	});

	test('opens the empty legacy shell like a new card and can publish basics without editing any fields', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ ...owner, visibility: { ...owner.visibility, card: 'public' } }] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		expect(screen.getByRole('button', { name: t.private }).getAttribute('aria-pressed')).toBe('true');
		await fireEvent.click(screen.getByRole('button', { name: i18n.ts.public }));
		await fireEvent.click(screen.getByText(i18n.ts.save));
		expect(mocks.api.mock.calls[1][1].visibility).toEqual(Object.fromEntries(basicFields.map(k => [k, 'public'])));
	});

	test('keeps hidden fields private when narrowing the audience of a custom card', async () => {
		const original = { ...withBasicVisibility(owner.visibility!, 'public'), signature: 'private', uid: 'followers' };
		mocks.api.mockResolvedValue({ profiles: [{ ...owner, visibility: original }] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		await fireEvent.click(screen.getByRole('button', { name: t.followers }));
		await fireEvent.click(screen.getByText(i18n.ts.save));
		const saved = { ...original, ...mocks.api.mock.calls[1][1].visibility };
		expect(saved.signature).toBe('private');
		expect(saved.uid).toBe('followers');
		expect(saved.nickname).toBe('followers');
	});

	test('bulk opt-in follows the card audience, and UID can be excluded before saving', async () => {
		mocks.api.mockResolvedValue({ profiles: [owner] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		await fireEvent.click(screen.getByRole('button', { name: t.followers }));
		await fireEvent.click(screen.getByText(t.selectAll));
		await fireEvent.click(screen.getByRole('checkbox', { name: t.field.uid }));
		expect(mocks.api).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByText(i18n.ts.save));
		expect(mocks.api.mock.calls[1][1].visibility).toEqual(Object.fromEntries(fields.filter(k => k !== 'uid').map(k => [k, 'followers'])));
	});

	test('does not overwrite old mixed visibility when editing a different option or canceling', async () => {
		const mixed = { ...owner, visibility: { ...owner.visibility!, card: 'public', nickname: 'followers', affinity: 'public' } };
		mocks.api.mockResolvedValue({ profiles: [mixed] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		expect((screen.getByRole('checkbox', { name: t.bond }) as HTMLInputElement).indeterminate).toBe(true);
		await fireEvent.click(screen.getByText(t.showBasic));
		await fireEvent.click(screen.getByText(t.selectAll));
		await fireEvent.click(screen.getByText(i18n.ts.cancel));
		await fireEvent.click(screen.getByText(t.privacy));
		await fireEvent.click(screen.getByRole('checkbox', { name: t.field.stats }));
		await fireEvent.click(screen.getByText(i18n.ts.save));
		expect(mocks.api.mock.calls[1][1].visibility).toEqual({ stats: 'public' });
	});

	test('hides a completely empty card from visitor profiles and previews', async () => {
		const empty = { id: owner.id, active: true, primary: true, available: [] };
		mocks.api.mockResolvedValueOnce({ profiles: [owner] }).mockResolvedValue({ profiles: [empty] });
		const screen = render(GameProfiles, { props: { userId: 'owner' } });
		await fireEvent.click(await screen.findByText(t.privacy));
		await fireEvent.click(screen.getByText(t.previewPublic));
		await screen.findByText(t.unavailable);
		await screen.rerender({ userId: 'other' });
		await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
		expect(screen.container.querySelector('section')).toBeNull();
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

	test('offers privacy actions instead of a logo-only image for an empty public card', async () => {
		mocks.api.mockResolvedValue({ profiles: [{
			...profile, updatedAt: 1700000000000,
			profile: { nickname: ' ', signature: '  ', members: [{ id: 0 }], titles: [{ id: 0 }] },
		}] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true, canPublishBasic: true } });
		await screen.findByText(t.sharePrivate);
		expect(screen.queryByAltText(t.sharePreview)).toBeNull();
		expect(screen.queryByText(i18n.ts.copyLink)).toBeNull();
		expect(screen.queryByText(t.compose)).toBeNull();
		expect(mocks.render).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByText(t.publishBasic));
		expect(screen.emitted().publishBasic).toEqual([[]]);
		await fireEvent.click(screen.getByText(t.privacy));
		expect(screen.emitted().settings).toEqual([[]]);
		expect(mocks.api).toHaveBeenCalledTimes(1);
		expect(mocks.api.mock.calls[0]).toEqual(['game-profiles/show', {
			userId: 'owner', cardId: owner.id, audience: 'public', summary: true,
		}, null, expect.anything(), 'network-only']);
		expect(mocks.post).not.toHaveBeenCalled();
	});

	test('never offers publication, settings or empty shares to a visitor', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ id: profile.id, active: true, primary: true, available: [] }] });
		const screen = render(GameProfileShare, { props: { userId: 'other', cardId: profile.id, owner: false, canPublishBasic: true } });
		await screen.findByText(t.unavailable);
		expect(screen.queryByRole('button')).toBeNull();
		expect(screen.queryByRole('textbox')).toBeNull();
		expect(mocks.render).not.toHaveBeenCalled();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	test('keeps records-only links usable without offering an empty image', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ ...profile, profile: undefined, available: ['history'] }] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true } });
		await screen.findByText(t.linkOnly);
		expect(screen.queryByText(t.publishBasic)).toBeNull();
		expect(screen.queryByText(i18n.ts._desktop.saveImage)).toBeNull();
		expect(screen.queryByText(t.copyImage)).toBeNull();
		expect(screen.getByText(i18n.ts.copyLink)).toBeTruthy();
		expect(mocks.render).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByText(t.compose));
		expect(mocks.post.mock.calls[0][0].initialText).toContain('/game-profile/owner/' + owner.id);
	});

	test('only renders a UID-only image when explicitly unmasked and removes it when masked again', async () => {
		mocks.api.mockResolvedValue({ profiles: [{ ...profile, profile: undefined, uid: owner.uid }] });
		const screen = render(GameProfileShare, { props: { userId: 'owner', cardId: owner.id, owner: true } });
		await screen.findByText(t.linkOnly);
		expect(mocks.render).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByLabelText(t.maskUid));
		await screen.findByAltText(t.sharePreview);
		expect(mocks.render.mock.calls[0][0].uid).toBe(owner.uid);
		await fireEvent.click(screen.getByLabelText(t.maskUid));
		await screen.findByText(t.linkOnly);
		expect(screen.queryByAltText(t.sharePreview)).toBeNull();
		expect(screen.queryByText(i18n.ts._desktop.saveImage)).toBeNull();
		expect(mocks.render).toHaveBeenCalledTimes(1);
		expect(mocks.api).toHaveBeenCalledTimes(1);
	});

	test('publishes localized controls and consent scopes in all three languages', () => {
		for (const lang of ['zh-CN', 'zh-TW', 'ja-JP']) {
			expect(Object.keys(locales[lang]._gameProfile.field).sort()).toEqual([...fields].sort());
			expect(locales[lang]._permissions['write:game-profiles']).toBeTruthy();
			expect(locales[lang]._permissions['read:game-profiles']).toBeTruthy();
			expect(locales[lang]._gameProfile.syncSource).toBeTruthy();
			expect(locales[lang]._gameProfile.publishBasic).toBeTruthy();
			expect(locales[lang]._gameProfile.audience).toBeTruthy();
			expect(locales[lang]._gameProfile.toolbox).toContain('NoyaBox');
		}
		expect(locales['zh-TW']._gameProfile.title).toBe('遊戲資料卡');
		expect(locales['ja-JP']._gameProfile.title).toBe('ゲームプロフィール');
	});
});

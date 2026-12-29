/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Endpoints } from 'misskey-js';
import { i18n } from '@/i18n.js';

export const fields = ['card', 'region', 'uid', 'nickname', 'level', 'avatarId', 'appellation', 'signature', 'titles', 'members', 'stats', 'history', 'ranking', 'affinity', 'updatedAt'] as const;
export type Card = Endpoints['game-profiles/show']['res']['profiles'][number];
export type Visibility = NonNullable<Card['visibility']>;
export type Access = Visibility['card'];
export const basicFields = ['region', 'nickname', 'level', 'avatarId', 'appellation', 'signature', 'titles', 'members'] as const;
export const extraFields = ['uid', 'stats', 'history', 'ranking', 'affinity', 'updatedAt'] as const;

// When opening up a previously restricted card, never uncover a dormant UID or history permission.
export function cappedAccess(access: Access, card: Access): Access {
	if (card === 'private' || access === 'private') return 'private';
	return card === 'followers' ? 'followers' : access;
}

// Older clients could publish a card with every single field still private.
export function visibleAudience(current: Visibility): Access {
	const contents = [...basicFields, ...extraFields].map(key => cappedAccess(current[key], current.card));
	return contents.includes('public') ? 'public' : contents.includes('followers') ? 'followers' : 'private';
}

export function withBasicVisibility(current: Visibility, access: Access): Visibility {
	const next = { ...current, card: access };
	for (const key of basicFields) next[key] = access;
	for (const key of extraFields) next[key] = cappedAccess(cappedAccess(current[key], current.card), access);
	return next;
}

export function hasVisibleContent(card: Card): boolean {
	return !!(card.region || card.uid || card.updatedAt || card.stats || card.available?.length ||
		(card.profile && Object.keys(card.profile).length));
}

// Never preview a different account or a management response, even for the card owner.
export function publicCardForLink(profiles: Card[], cardId: string): Card | undefined {
	return profiles.find(c => c.active && c.id === cardId && c.visibility == null && c.revision == null);
}

type Region = NonNullable<Card['region']>;
type Title = { name?: string; long?: string; short?: string; starIcons?: number[] };
export type Artwork = {
	avatars?: Record<number, string>;
	frames?: Record<number, string>;
	stars?: Record<number, string>;
	cards?: Record<number, string>;
	titles?: Record<string, Title & { levels?: (Title & { level: number })[] }>;
	epithets?: Record<number, string>;
	items?: Record<number, { name: string; rarity: number; kind: string; icon?: string }>;
	banners?: Record<number, string>;
};

export const noyaBoxIcon = '/client-assets/camp/branding/noyabox-v1.png';
export const noyaBoxUrl = 'https://www.stellasora.cafe/noyabox/';
export const campLogo = '/client-assets/trekker-camp/branding/wordmark-dark-v1.png';

const root = '/client-assets/camp/profiles/v1/';

export async function getArtwork(region: Region = 'cn', signal?: AbortSignal): Promise<Artwork> {
	const response = await window.fetch(root + region + '.json', { signal, credentials: 'omit', cache: 'no-cache' });
	if (!response.ok) throw new Error('Missing game artwork');
	return response.json();
}

export function asset(path?: string): string | undefined {
	if (!path || !/^[a-z0-9_/-][a-z0-9_./-]*\.(?:png|webp|jpe?g)$/i.test(path) || path.includes('..')) return;
	return root + path;
}

export function cardLabel(card: Card, index: number): string {
	const t = i18n.ts._gameProfile;
	return [
		card.region && t.region[card.region],
		card.profile?.nickname,
		card.uid ? 'UID ' + card.uid : undefined,
		!card.active ? t.archived : card.primary ? t.primary : undefined,
	].filter(Boolean).join(' · ') || t.title + ' ' + (index + 1);
}

// Star group IDs are not counts. Each server manifest supplies exact slot icons.
function hearts(art: Artwork, variant?: Title) {
	const icons = (variant?.starIcons ?? []).map(id => asset(art.stars?.[id]));
	return icons.every((icon): icon is string => !!icon) ? icons : [];
}

// This projection is used by both the live card and share image renderer. Never recover
// missing fields from the owner's other profiles, local storage or previous views.
export function portrait(card: Card, art: Artwork, maskUid = false) {
	const p = card.profile ?? {};
	const t = i18n.ts._gameProfile;
	const prefix = p.titlePrefix ? art.epithets?.[p.titlePrefix] : '';
	const suffix = p.titleSuffix ? art.epithets?.[p.titleSuffix] : '';
	return {
		region: card.region && t.region[card.region],
		uid: maskUid ? undefined : card.uid,
		nickname: p.nickname,
		level: p.level,
		appellation: p.appellation || [prefix, suffix].filter(Boolean).join(card.region === 'intl' || card.region === 'kr' ? ' ' : ''),
		signature: p.signature,
		avatar: p.avatarId ? asset(art.avatars?.[p.avatarId]) : undefined,
		frame: p.frameId ? asset(art.frames?.[p.frameId]) : undefined,
		showCard: p.showSkinId ? asset(art.cards?.[p.showSkinId]) : undefined,
		titles: (p.titles ?? []).flatMap(({ id, name, level }, slot) => {
			if (!id) return [];
			const packed = id >= 10000000;
			const base = packed ? Math.floor(id / 100) : id;
			const title = art.titles?.[id] ?? art.titles?.[base];
			const grade = level || (packed ? id % 100 : undefined);
			const variant = title?.levels?.findLast(v => grade != null && v.level <= grade) ?? title;
			const file = slot === 0 ? variant?.long : variant?.short;
			return [{
				slot,
				label: name || title?.name || i18n.tsx._gameProfile.titleFallback({ id }),
				url: asset(file),
				hearts: hearts(art, variant),
				grade: variant?.starIcons?.length === 0 && grade !== 99 ? undefined : grade,
			}];
		}),
		members: (p.members ?? []).slice(0, 3).map(m => m.id === 0 ? null : ({
			name: m.name || art.items?.[m.id]?.name || i18n.tsx._gameProfile.memberFallback({ id: m.id }),
			level: m.level,
			image: asset(art.cards?.[m.skinId || m.id]),
		})),
		total: card.stats?.total,
	};
}

export type Portrait = ReturnType<typeof portrait>;

// Only cache the regional art index. A share must check the current public fields again at export.
const previewIndexes = new Map<string, Promise<Artwork>>();

export function previewArtwork(card: Card): Promise<Artwork> | undefined {
	const p = card.profile;
	if (!p || !(p.avatarId || p.showSkinId || p.titlePrefix || p.titleSuffix || p.titles?.length || p.members?.length)) return;
	const region = card.region ?? 'cn';
	let index = previewIndexes.get(region);
	if (!index) {
		index = getArtwork(region, AbortSignal.timeout(6000)).catch(() => {
			previewIndexes.delete(region);
			return {};
		});
		previewIndexes.set(region, index);
	}
	return index;
}

// The timeline and exported image display exactly this subset. Never retain the UID or record details.
export function profilePreview(card: Card, art: Artwork = {}) {
	const p = portrait(card, art, true);
	const labels = i18n.ts._gameProfile.field;
	const description = p.signature?.trim() || p.titles.map(b => b.label).join(' · ') ||
		p.members.map(m => m?.name).filter(Boolean).join(' · ') ||
		(p.total != null ? i18n.tsx._gameProfile.pullCount({ count: p.total }) : card.available?.map(key => labels[key]).join(' · '));
	return {
		region: p.region, nickname: p.nickname, level: p.level, appellation: p.appellation, description,
		avatar: p.avatar, frame: p.frame, showCard: p.showCard,
	};
}

export type ProfilePreview = ReturnType<typeof profilePreview>;

export function hasBasicContent(view: Portrait): boolean {
	return !!(view.nickname?.trim() || view.appellation?.trim() || view.level != null || view.avatar ||
		view.signature?.trim() || view.titles.length || view.members.some(Boolean));
}

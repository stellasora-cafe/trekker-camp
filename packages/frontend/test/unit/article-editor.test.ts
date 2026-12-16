/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { parse } from 'mfm-js';
import { expect, test } from 'vitest';
import { articleDoc, articleSource } from '@/pages/articles/article-editor.js';
import { parsePotentials, potentialSource, potentialText } from '@/pages/articles/potential.js';
import type { PotentialRef, PotentialRow } from '@/pages/articles/potential.js';
import { articleImages, remapArticleImages, draftSnippet } from '@/utility/article-mfm.js';

test('long articles preserve MFM and image positions across visual editing', () => {
	const body = [
		'$[x3 营地手记]', '2026. 沿溪向北', '1. <b>启程</b>', '2. $[sparkle 看星星]',
		'\u0060$[img 1]\u0060', '$[img 2]', '旅'.repeat(100001) + '🌠',
	].join('\n');
	const source = articleSource(articleDoc(body));
	expect(source === body).toBe(true);
	expect(draftSnippet(source)).toContain('营地手记 2026. 沿溪向北 1. 启程 2. 看星星');
	const positions = articleImages(source);
	expect([...positions.values()]).toEqual([2]);
	expect(remapArticleImages(source, n => n - 1, positions)).toContain('\u0060$[img 1]\u0060\n$[img 1]');
});

test('potential rows keep only custom text across languages without referencing files', () => {
	const cards = Array.from({ length: 13 }, (_, i) => ({ id: 510301 + i, level: i % 7 }));
	const name = '自定 ] </plain> #标签 $[img 7]';
	const row: PotentialRow = { size: 'm', cards: [{ ...cards[0], name, full: '第一行\n第二行' }, ...cards.slice(1)] };
	const custom: PotentialRef = { id: 'rainbow', levelText: '战力 ∞', name, full: '自创效果' };
	const mixed: PotentialRow = { size: 's', cards: [{ id: 'gold', level: 0 }, custom, { id: 'rainbow', level: 3 }, { ...cards[0], levelText: '' }] };
	const mixedSource = potentialSource(mixed);
	expect(parsePotentials(parse(articleSource(articleDoc(mixedSource)))[0])).toEqual(mixed);
	expect(articleImages(mixedSource).size).toBe(0);
	const source = potentialSource(row);
	const body = '开场\n' + source + '\n正文';
	expect(articleSource(articleDoc(body))).toBe(body);
	expect(draftSnippet(body)).toBe('开场 正文');
	expect(articleImages(body).size).toBe(0);
	const parsed = parsePotentials(parse(source)[0]);
	expect(parsed).toEqual(row);
	expect(parsed?.cards).toHaveLength(13);
	const card = parsed!.cards[0];
	const entry = {
		id: cards[0].id, name: '原名', characterId: 1, character: '角色', frame: 4 as const,
		category: 'master_specific', categoryLabel: '核心', levels: [{ level: 0, brief: '简介', full: '原文' }],
	};
	expect(potentialText({ ...cards[0], levelText: '超限' }, entry)).toMatchObject({ customized: true, brief: '简介', full: '原文' });
	expect(potentialText(card, entry)).toMatchObject({ name, brief: '简介', full: '第一行\n第二行' });
	expect(potentialText(card, { ...entry, levels: [{ level: 0, brief: '説明', full: '原文' }] })).toMatchObject({ name, brief: '説明' });
});

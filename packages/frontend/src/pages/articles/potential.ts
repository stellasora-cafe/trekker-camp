/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MfmNode } from 'mfm-js';

export type PotentialRef = {
	id: number;
	level: number;
	name?: string;
	character?: string;
	brief?: string;
	full?: string;
};

export type PotentialRow = { size: 's' | 'm' | 'l'; cards: PotentialRef[] };

export type PotentialCard = {
	id: number;
	characterId: number;
	category: string;
	categoryLabel: string;
	character: string;
	name: string;
	frame: 4 | 5;
	levels: { level: number; brief: string; full: string }[];
};

export const rowLimit = 6;
const fields = ['name', 'character', 'brief', 'full'] as const;

export function potentialText(card: PotentialRef, entry?: PotentialCard) {
	const level = entry?.levels.find(item => item.level === card.level);
	return {
		name: card.name || entry?.name || '#' + card.id,
		character: card.character || entry?.character,
		brief: card.brief || level?.brief,
		full: card.full || level?.full,
		customized: fields.some(key => !!card[key]),
	};
}

// Keep the ordinary case readable in MFM. Only user overrides need a plain literal.
export function potentialSource(row: PotentialRow): string {
	const tokens = row.cards.map(card => {
		const key = card.id + ':' + card.level;
		const overrides = Object.fromEntries(fields.filter(field => card[field]?.trim()).map(field => [field, card[field]]));
		if (!Object.keys(overrides).length) return key;
		const json = JSON.stringify(overrides).replaceAll('<', '\\u003c').replaceAll('$[', '\\u0024[');
		return key + '<plain>\n' + json + '\n</plain>';
	});
	return '$[potentials.size=' + row.size + ' ' + tokens.join(' ') + ']';
}

export function parsePotentials(node?: MfmNode): PotentialRow | null {
	if (node?.type !== 'fn' || node.props.name !== 'potentials') return null;
	const size = node.props.args.size ?? 'm';
	if (size !== 's' && size !== 'm' && size !== 'l') return null;
	const cards: PotentialRef[] = [];
	let last: PotentialRef | undefined;
	for (const child of node.children) {
		if (child.type === 'text') {
			for (const token of child.props.text.trim().split(/\s+/)) {
				const match = /^([1-9]\d{0,8}):([0-6])$/.exec(token);
				if (!match || cards.length >= rowLimit) return null;
				last = { id: Number(match[1]), level: Number(match[2]) };
				cards.push(last);
			}
		} else if (child.type === 'plain' && last) {
			try {
				const values = JSON.parse(child.children[0].props.text);
				for (const key of fields) {
					if (typeof values[key] === 'string' && values[key].trim()) last[key] = values[key];
				}
			} catch {
				return null;
			}
			last = undefined;
		} else {
			return null;
		}
	}
	return cards.length ? { cards, size } : null;
}

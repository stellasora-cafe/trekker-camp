/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MfmNode } from 'mfm-js';

export type PotentialRef = (
	| { id: number; level: number }
	| { id: 'gold' | 'rainbow'; level?: number }
) & {
	levelText?: string;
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

export const textFields = ['name', 'character', 'brief', 'full'] as const;
export const fields = [...textFields, 'levelText'] as const;

// An empty label explicitly hides the level, including on a catalog card.
function hasOverride(field: typeof fields[number], value: unknown): value is string {
	return typeof value === 'string' && (field === 'levelText' || value.trim() !== '');
}

export function potentialText(card: PotentialRef, entry?: PotentialCard) {
	const level = entry?.levels.find(item => item.level === card.level);
	const customCard = typeof card.id !== 'number';
	return {
		customCard,
		name: card.name || entry?.name || (customCard ? '' : '#' + card.id),
		character: card.character || entry?.character,
		brief: card.brief || level?.brief,
		full: card.full || level?.full,
		customized: fields.some(key => hasOverride(key, card[key])),
	};
}

// Keep the ordinary case readable in MFM. Only user overrides need a plain literal.
export function potentialSource(row: PotentialRow): string {
	const tokens = row.cards.map(card => {
		const key = card.level == null ? card.id : card.id + ':' + card.level;
		const overrides = Object.fromEntries(fields.filter(field => hasOverride(field, card[field])).map(field => [field, card[field]]));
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
				if (token === 'gold' || token === 'rainbow') {
					last = { id: token };
					cards.push(last);
					continue;
				}
				const match = /^([1-9]\d{0,8}|gold|rainbow):([0-6])$/.exec(token);
				if (!match) return null;
				const level = Number(match[2]);
				last = match[1] === 'gold' || match[1] === 'rainbow' ? { id: match[1], level } : { id: Number(match[1]), level };
				cards.push(last);
			}
		} else if (child.type === 'plain' && last) {
			try {
				const values = JSON.parse(child.children[0].props.text);
				for (const key of fields) {
					if (hasOverride(key, values[key])) last[key] = values[key];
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

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { SchemaType, Schema } from '@/misc/json-schema.js';

export const region = { type: 'string', enum: ['cn', 'bili', 'jp', 'tw', 'intl', 'kr'] } as const;
export const uid = { type: 'string', pattern: '^[1-9][0-9]{4,14}$' } as const;
export const cardId = { type: 'string', pattern: '^[a-f0-9]{32}$' } as const;
const integer = { type: 'integer', minimum: 0, maximum: 2147483647 } as const;
const positive = { ...integer, minimum: 1 } as const;
const timestamp = { type: 'integer', minimum: 1, maximum: 8640000000000000 } as const;
const name = { type: 'string', maxLength: 128, pattern: '^[^\\x00]*$' } as const;
const flag = { type: 'boolean' } as const;
export const binding = { id: cardId, revision: positive } as const;
export const bindingParams = { type: 'object', properties: binding, required: ['id', 'revision'] } as const;
export const fields = [
	'card', 'uid', 'region', 'nickname', 'level', 'avatarId', 'appellation', 'signature', 'titles', 'members',
	'stats', 'history', 'ranking', 'affinity', 'updatedAt',
] as const;
const audience = { type: 'string', enum: ['private', 'followers', 'public'] } as const;
export type Field = typeof fields[number];
export type Visibility = Record<Field, SchemaType<typeof audience>>;
export const visibility = {
	type: 'object', additionalProperties: false, required: [],
	properties: Object.fromEntries(fields.map(key => [key, audience])) as Record<Field, typeof audience>,
} as const;

const title = {
	type: 'object', additionalProperties: false, required: ['id'],
	properties: { id: integer, level: integer, name },
} as const;
const member = {
	type: 'object', additionalProperties: false, required: ['id'],
	properties: { id: integer, skinId: integer, name, level: integer },
} as const;
const profile = {
	type: 'object', additionalProperties: false, minProperties: 1, required: [],
	properties: {
		nickname: name, level: positive, avatarId: integer, showSkinId: integer, frameId: integer,
		appellation: name, titlePrefix: integer, titleSuffix: integer, signature: { ...name, maxLength: 1024 },
		titles: { type: 'array', maxItems: 12, items: title },
		members: { type: 'array', maxItems: 3, items: member },
	},
} as const;
const history = {
	type: 'array', maxItems: 50000, items: {
		type: 'object', additionalProperties: false,
		required: ['category', 'gid', 'time', 'ids'],
		properties: {
			category: integer, gid: integer, time: timestamp,
			ids: { type: 'array', minItems: 1, maxItems: 100, items: positive },
		},
	},
} as const;
const traveler = { id: positive, name, level: integer } as const;
const affinity = {
	type: 'array', maxItems: 5000, items: {
		type: 'object', additionalProperties: false,
		required: ['id', 'name', 'level', 'exp', 'need', 'ratio', 'favorite'],
		properties: {
			...traveler, exp: integer, need: integer, favorite: flag,
			ratio: { type: 'number', minimum: 0, maximum: 1 },
		},
	},
} as const;
const stats = {
	type: 'object', required: ['total', 'pools'],
	properties: {
		total: integer,
		pools: { type: 'array', items: { type: 'object', required: ['category', 'count'], properties: { category: integer, count: integer } } },
	},
} as const;
export const syncParams = {
	...bindingParams, properties: { ...binding, profile, profileAt: timestamp, affinity, affinityAt: timestamp, history },
} as const;
export type Region = SchemaType<typeof region>;
export type Profile = SchemaType<typeof profile>;
export type Affinity = SchemaType<typeof affinity>;
export type History = SchemaType<typeof history>;
export type Stats = SchemaType<typeof stats>;
export type SyncRequest = SchemaType<typeof syncParams>;

function optional<T extends Schema>(s: T) {
	return { ...s, optional: true } as const;
}

const profileResponse = {
	type: 'object', properties: {
		...Object.fromEntries(Object.entries(profile.properties).map(([key, s]) => [key, optional(s)])),
		titles: optional({ ...profile.properties.titles, items: {
			...title, properties: { id: integer, name: optional(name), level: optional(integer) },
		} }),
		members: optional({ ...profile.properties.members, items: {
			...member, properties: { id: integer, name: optional(name), level: optional(integer), skinId: optional(integer) },
		} }),
	},
} as const;
export const summaryResponse = {
	type: 'object', properties: { ...binding, region, uid, active: flag, nickname: optional(name) },
} as const;
export const syncResponse = {
	type: 'object', properties: {
		...summaryResponse.properties, profile: optional(profileResponse), profileAt: optional(timestamp),
		affinity: optional(affinity), affinityAt: optional(timestamp), history,
	},
} as const;
export const cardResponse = {
	type: 'object', properties: {
		id: cardId, active: flag, primary: flag, revision: optional(positive), uid: optional(uid), region: optional(region),
		visibility: optional(visibility), updatedAt: optional(timestamp), profile: optional(profileResponse),
		stats: optional(stats), history: optional(history), affinity: optional(affinity),
		ranking: optional({ type: 'array', items: { type: 'object', properties: traveler } } as const),
		available: { type: 'array', items: { type: 'string', enum: ['history', 'affinity', 'ranking'] } },
	},
} as const;

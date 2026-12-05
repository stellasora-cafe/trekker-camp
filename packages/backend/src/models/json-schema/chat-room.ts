/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export const packedChatRoomSchema = {
	type: 'object',
	properties: {
		protocolVersion: { type: 'number', optional: true, nullable: false },
		currentEpoch: { type: 'number', optional: true, nullable: false },
		rosterRev: { type: 'number', optional: true, nullable: false },
		policyRecord: { type: 'string', optional: true, nullable: true },
		policyRev: { type: 'number', optional: true, nullable: false },
		metaRev: { type: 'number', optional: true, nullable: false },
		historyVisibleToNewMembers: { type: 'boolean', optional: true, nullable: false },
		historyFloor: { type: 'number', optional: true, nullable: false },
		metadataCiphertext: { type: 'string', optional: true, nullable: true },
		metadataRecord: { type: 'string', optional: true, nullable: true },
		id: {
			type: 'string',
			optional: false, nullable: false,
		},
		createdAt: {
			type: 'string',
			format: 'date-time',
			optional: false, nullable: false,
		},
		ownerId: {
			type: 'string',
			optional: false, nullable: false,
		},
		owner: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'UserLite',
		},
		name: {
			type: 'string',
			optional: false, nullable: false,
		},
		description: {
			type: 'string',
			optional: false, nullable: false,
		},
		isMuted: {
			type: 'boolean',
			optional: true, nullable: false,
		},
		invitationExists: {
			type: 'boolean',
			optional: true, nullable: false,
		},
	},
} as const;

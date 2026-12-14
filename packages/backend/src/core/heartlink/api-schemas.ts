/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export const revisionResponse = {
	type: 'object', properties: {
		directoryRev: { type: 'number', optional: false, nullable: false },
		securityRev: { type: 'number', optional: false, nullable: false },
		ktRef: { type: 'string', optional: false, nullable: false },
	},
} as const;

export const epochResponse = {
	type: 'object', properties: {
		convId: { type: 'string', optional: false, nullable: false },
		epoch: { type: 'number', optional: false, nullable: false },
		parentHash: { type: 'string', optional: false, nullable: false },
		commitHash: { type: 'string', optional: false, nullable: false },
		manifest: { type: 'string', optional: false, nullable: false },
		signatures: { type: 'string', optional: false, nullable: false },
		membershipAuth: { type: 'string', optional: false, nullable: false },
		directoryRev: { type: 'array', optional: false, nullable: false, items: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'integer' }], unevaluatedItems: false } },
		accessHash: { type: 'string', optional: false, nullable: false },
		envelopeRoot: { type: 'string', optional: false, nullable: false },
		convSeq: { type: 'string', optional: false, nullable: false },
		stampBody: { type: 'string', optional: false, nullable: true },
		serverStamp: { type: 'string', optional: false, nullable: true },
	},
} as const;

export const envelopeResponse = {
	type: 'object', properties: {
		convId: { type: 'string', optional: false, nullable: false },
		epoch: { type: 'number', optional: false, nullable: false },
		recipientKind: { type: 'string', optional: false, nullable: false },
		recipientId: { type: 'string', optional: false, nullable: false },
		keyGen: { type: 'number', optional: false, nullable: false },
		purpose: { type: 'string', optional: false, nullable: false },
		grantId: { type: 'string', optional: false, nullable: false },
		issuerDeviceId: { type: 'string', optional: false, nullable: false },
		recipientKeyHash: { type: 'string', optional: false, nullable: false },
		kemCt: { type: 'string', optional: false, nullable: false },
		sealedKey: { type: 'string', optional: false, nullable: false },
		proof: { type: 'string', optional: false, nullable: false },
		grantSig: { type: 'string', optional: false, nullable: false },
	},
} as const;

export const blobResponse = {
	type: 'object', properties: {
		userId: { type: 'string', optional: false, nullable: false },
		kind: { type: 'string', optional: false, nullable: false },
		objectId: { type: 'string', optional: false, nullable: false },
		revision: { type: 'number', optional: false, nullable: false },
		providerId: { type: 'string', optional: false, nullable: false },
		keyGen: { type: 'number', optional: false, nullable: false },
		prevHash: { type: 'string', optional: false, nullable: false },
		ciphertext: { type: 'string', optional: false, nullable: false },
		writerSig: { type: 'string', optional: false, nullable: false },
		opId: { type: 'string', optional: false, nullable: false },
		headHash: { type: 'string', optional: false, nullable: false },
	},
} as const;

export const deviceResponse = {
	type: 'object', properties: {
		deviceId: { type: 'string', optional: false, nullable: false },
		kind: { type: 'string', optional: false, nullable: false },
		ownerCert: { type: 'string', optional: false, nullable: false },
		revokedAt: { type: 'string', optional: false, nullable: true },
	},
} as const;

export const identityResponse = {
	type: 'object', properties: {
		opaqueAccountId: { type: 'string' },
		userId: { type: 'string', optional: false, nullable: false },
		identityGen: { type: 'number', optional: false, nullable: false },
		ik: { type: 'string', optional: false, nullable: false },
		inboxGen: { type: 'number', optional: false, nullable: false },
		inboxBundle: { type: 'string', optional: false, nullable: false },
		directoryRev: { type: 'number', optional: false, nullable: false },
		securityRev: { type: 'number', optional: false, nullable: false },
		ktRef: { type: 'string', optional: false, nullable: false },
		status: { type: 'string', optional: false, nullable: false },
	},
} as const;

export const historyResponse = {
	type: 'object', properties: {
		snapshot: { type: 'string' },
		event: { type: 'string', optional: false, nullable: false },
		actorSig: { type: 'string', optional: false, nullable: false },
		leafIndex: { type: 'string', optional: false, nullable: false },
		leafHash: { type: 'string', optional: false, nullable: false },
	},
} as const;

export const siteKeysResponse = {
	type: 'object', properties: {
		delivery: { type: 'string', optional: false, nullable: false },
		directory: { type: 'string', optional: false, nullable: false },
		vault: { type: 'string', optional: false, nullable: false },
		moderation: { type: 'string', optional: false, nullable: true },
	},
} as const;

export const ticketResponse = {
	type: 'object', properties: {
		ticket: { type: 'string', optional: false, nullable: false },
		hello: { type: 'string', optional: true, nullable: false },
	},
} as const;

const ktStrings = { type: 'array', items: { type: 'string' } } as const;
export const ktResponse = {
	type: 'object', properties: {
		signedHead: { type: 'string' }, treeSize: { type: 'integer' }, leafIndex: { type: 'integer' },
		event: { type: 'string' }, accountProof: { type: 'string' }, convProof: { type: 'string', nullable: true },
		inclusionProof: { type: 'string' }, consistencyProof: { type: 'string' },
		allDmsGrants: ktStrings, specificGrants: ktStrings, witnesses: ktStrings,
		certificates: { type: 'array', items: { type: 'object', properties: { delegationId: { type: 'string' }, cert: { type: 'string' }, peerProof: { type: 'string', nullable: true } } } },
		trustMode: { type: 'string', enum: ['tofu', 'witnessed'] },
	},
} as const;

export const directoryResponse = {
	type: 'object', properties: {
		identity: identityResponse, kt: ktResponse,
		activeInboxBundle: { type: 'string', nullable: true },
		signedHead: { type: 'string' },
		genesis: { type: 'string' },
		devices: { type: 'array', items: deviceResponse },
		previousSignerCert: { type: 'string', optional: true, nullable: false },
		history: { type: 'array', items: historyResponse },
		siteKeys: siteKeysResponse,
	},
} as const;

export const controlReceipt = {
	type: 'object', properties: {
		id: { type: 'string' }, convId: { type: 'string' }, convSeq: { type: 'string' }, stampBody: { type: 'string' }, serverStamp: { type: 'string' },
	},
} as const;

export const syncResponse = { type: 'object', properties: {
	items: { type: 'array', items: { type: 'object', properties: {
		type: { type: 'string', enum: ['message', 'control', 'tombstone'] },
		convSeq: { type: 'string' },
		messageId: { type: 'string', optional: true, nullable: true },
		kind: { type: 'string', optional: true, nullable: true },
		commit: { type: 'string', optional: true, nullable: true },
		wire: { type: 'string', optional: true, nullable: true },
		stampBody: { type: 'string', optional: true, nullable: true },
		serverStamp: { type: 'string', optional: true, nullable: true },
		deleteEventId: { type: 'string', optional: true, nullable: true },
		convId: { type: 'string', optional: true, nullable: true },
		fromUserId: { type: 'string', optional: true, nullable: true },
		serverCreatedAt: { type: 'string', optional: true, nullable: true },
		deletedAt: { type: 'string', optional: true, nullable: true },
		wireHash: { type: 'string', optional: true, nullable: true },
		frankingTag: { type: 'string', optional: true, nullable: true },
	} } },
	hasMore: { type: 'boolean' }, cursor: { type: 'string' },
} } as const;

export const joinContextResponse = {
	type: 'object', properties: {
		convId: { type: 'string' }, ownerId: { type: 'string' }, accessRev: { type: 'number' }, rosterRev: { type: 'number' },
		policyRev: { type: 'number' }, historyVisibleToNewMembers: { type: 'boolean' }, head: epochResponse,
		policyRecord: { type: 'string', nullable: true }, signedInvite: { type: 'string' }, previewEnvelope: { type: 'string', nullable: true },
		bundles: { type: 'array', items: { type: 'object', properties: {
			userId: { type: 'string' }, ik: { type: 'string' }, identityGen: { type: 'number' }, inboxBundle: { type: 'string' },
			directoryRev: { type: 'number' }, securityRev: { type: 'number' }, ktRef: { type: 'string' }, historyFloor: { type: 'number' },
			certificates: { type: 'array', items: { type: 'object', properties: { ownerCert: { type: 'string' }, revoked: { type: 'boolean' } } } },
		} } },
	},
} as const;

const string = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const nullableString = { type: 'string', nullable: true } as const;
const nullableNumber = { type: 'number', nullable: true } as const;
const state = { state: string, version: integer } as const;
const caseNotice = { reportId: string, appealId: string, convId: string, accusedConvSeqs: ktStrings, allowedWindow: ktStrings,
	maxAppealMessages: integer, deadlineAt: nullableString } as const;
export const caseStateResponse = { type: 'object', properties: state } as const;
export const appealTicketResponse = { type: 'object', properties: { appealTicket: string } } as const;
export const appealListResponse = { type: 'array', items: { type: 'object', properties: { ...caseNotice, ...state, outcome: nullableString } } } as const;
export const appealDetailResponse = { type: 'object', properties: { ...caseNotice, ...state, outcome: nullableString, decision: nullableString, caseKeyId: { ...string, optional: true }, expiresAt: { ...integer, optional: true },
	casePublicKey: { ...string, optional: true }, signature: { ...string, optional: true }, signedBundle: { ...string, optional: true }, mainMessageId: string, round: integer, remaining: integer, supplement: nullableString } } as const;
export const submissionResponse = { type: 'object', properties: { ...state, reportId: string, appealId: string } } as const;
export const caseTimelineResponse = { type: 'object', properties: { ...caseNotice, ...state, outcome: nullableString, round: integer,
	allowedMinSeq: string, allowedMaxSeq: string, stopReasons: ktStrings, timeline: { type: 'array', items: { type: 'object', properties: {
		convSeq: string, messageId: nullableString, kind: string, status: string, deletedAt: nullableNumber, fromUserId: nullableString, serverCreatedAt: nullableNumber,
		text: nullableString, body: nullableString, submitterRoles: ktStrings, verificationLevel: nullableString,
		disclosures: { type: 'array', items: { type: 'object', properties: { evidenceId: string, role: string, peerReceipt: nullableString,
			selectedAttachments: { type: 'array', items: { type: 'array' } }, attachments: { type: 'array', items: { type: 'object',
				properties: { blobId: string, ciphertextBytes: integer, status: string, fileOpening: string } } } } } },
	} } }, statements: { type: 'array', items: { type: 'object', properties: { role: string, round: integer, note: string } } },
	tamperedRejections: { type: 'array', items: { type: 'object', properties: { requestId: string, round: integer, createdAt: string, reason: string } } },
} } as const;
export const agentListResponse = { type: 'array', items: { type: 'object', properties: {
	delegationId: string, agentDeviceId: string, tokenBindingId: string, mode: string, scopeKind: string, scopeValues: { type: 'array' }, historyMode: string,
	identityGen: integer, securityRev: integer, serial: integer, cert: string, expiresAt: integer, autoRenew: { type: 'boolean' }, leaseSeconds: integer,
	lastRenewedAt: integer, revoked: { type: 'boolean' }, awaitingSignedRevocation: { type: 'boolean' }, directoryRev: integer,
	currentSecurityRev: integer, entryHash: string, directoryEvent: string,
} } } as const;

export const commitParams = {
	type: 'object',
	properties: {
		expectedParent: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		expectedAccessRev: { type: 'integer', minimum: 0, maximum: 2147483647 },
		commit: { type: 'string', minLength: 1, maxLength: 65536 },
		envelopes: { type: 'array', minItems: 1, maxItems: 51, items: {
			type: 'object', properties: {
				recipientId: { type: 'string', minLength: 1, maxLength: 128 },
				envelope: { type: 'string', minLength: 1, maxLength: 65536 },
			}, required: ['recipientId', 'envelope'],
		} },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['expectedParent', 'expectedAccessRev', 'commit', 'envelopes', 'opId'],
} as const;

export const encryptedParams = {
	encryptionVersion: { type: 'integer' },
	text: { type: 'string', nullable: true },
	fileId: { type: 'string', nullable: true },
	reaction: { type: 'string', nullable: true },
	wire: { type: 'string', maxLength: 43691 },
	expectedEpochHash: { type: 'string', maxLength: 64 },
	initialCommit: commitParams,
} as const;

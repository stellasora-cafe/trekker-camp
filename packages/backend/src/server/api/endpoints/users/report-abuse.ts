/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { GetterService } from '@/server/api/GetterService.js';
import { RoleService } from '@/core/RoleService.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';
import { AbuseReportService } from '@/core/AbuseReportService.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['users'],

	requireCredential: true,
	kind: 'write:report-abuse',
	limit: { duration: 60000, max: 60 },

	description: 'File an account report, reserve a Heartlink case key, or submit encrypted DM evidence.',
	res: { type: 'object', optional: true, properties: { reportId: { type: 'string' }, appealId: { type: 'string', optional: true },
		blobId: { type: 'string', optional: true }, index: { type: 'integer', optional: true }, caseKeyId: { type: 'string', optional: true }, signedBundle: { type: 'string', optional: true }, casePublicKey: { type: 'string', optional: true },
		signature: { type: 'string', optional: true }, expiresAt: { type: 'integer', optional: true }, state: { type: 'string', optional: true }, version: { type: 'integer', optional: true } } },

	errors: {
		...errors,
		noSuchUser: {
			message: 'No such user.',
			code: 'NO_SUCH_USER',
			id: '1acefcb5-0959-43fd-9685-b48305736cb5',
		},

		cannotReportYourself: {
			message: 'Cannot report yourself.',
			code: 'CANNOT_REPORT_YOURSELF',
			id: '1e13149e-b1e8-43cf-902e-c01dbfcb202f',
		},

		cannotReportAdmin: {
			message: 'Cannot report the admin.',
			code: 'CANNOT_REPORT_THE_ADMIN',
			id: '35e166f5-05fb-4f87-a2d5-adb42676d48f',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', format: 'misskey:id' },
		encryptionVersion: { type: 'integer', minimum: 0, maximum: 1 },
		operation: { type: 'string', enum: ['prepare', 'submit', 'upload-part'] },
		convId: { type: 'string', minLength: 1, maxLength: 128 },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		messageId: { type: 'string', minLength: 1, maxLength: 128 },
		reportId: { type: 'string', minLength: 1, maxLength: 128 },
		caseKeyId: { type: 'string', minLength: 1, maxLength: 128 },
		requestId: { type: 'string', minLength: 1, maxLength: 128 },
		expiresAt: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		signature: { type: 'string', minLength: 1, maxLength: 65536 },
		blobId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' }, index: { type: 'integer', minimum: 0, maximum: 99 },
		ciphertext: { type: 'string', maxLength: 349623 },
		chatEvidence: { type: 'string', minLength: 1, maxLength: 2796203 },
		comment: { type: 'string', minLength: 1, maxLength: 2048 },
	},
	required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private getterService: GetterService,
		private roleService: RoleService,
		private abuseReportService: AbuseReportService,
		private heartlink: HeartlinkAbuseService,
	) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token?.permission.some(p => p.startsWith('heartlink:agent:')), 'scope');
			// Lookup user
			const targetUser = await this.getterService.getUser(ps.userId).catch(err => {
				if (err.id === '15348ddd-432d-49c2-8a5a-8069753becff') throw new ApiError(meta.errors.noSuchUser);
				throw err;
			});

			if (targetUser.id === me.id) {
				throw new ApiError(meta.errors.cannotReportYourself);
			}

			if (await this.roleService.isAdministrator(targetUser)) {
				throw new ApiError(meta.errors.cannotReportAdmin);
			}

			if (ps.encryptionVersion === 1 || ps.operation) {
				check(Object.keys(ps).every(k => ['i', 'encryptionVersion', 'operation', 'userId', 'convId', 'messageId', 'reportId', 'caseKeyId', 'deviceId', 'expiresAt', 'requestId', 'signature', 'chatEvidence', 'blobId', 'index', 'ciphertext'].includes(k)));
				check(ps.encryptionVersion === 1 && ps.operation && ps.comment === undefined && ps.deviceId && ps.expiresAt && ps.signature && ps.requestId && ps.convId);
				const proof = { userId: ps.userId, convId: ps.convId, deviceId: ps.deviceId, requestId: ps.requestId, expiresAt: ps.expiresAt, signature: ps.signature };
				if (ps.operation === 'upload-part') {
					check(ps.reportId && ps.blobId && ps.index !== undefined && ps.ciphertext);
					return this.heartlink.uploadPart(me.id, { reportId: ps.reportId, requestId: ps.requestId, blobId: ps.blobId, index: ps.index, ciphertext: ps.ciphertext }, true, proof);
				}
				check(ps.blobId === undefined && ps.index === undefined && ps.ciphertext === undefined);
				if (ps.operation === 'prepare') {
					check(ps.messageId);
					return this.heartlink.prepare(me.id, { ...proof, messageId: ps.messageId });
				}
				check(ps.reportId && ps.caseKeyId && ps.chatEvidence);
				return this.heartlink.submit(me.id, { ...proof, reportId: ps.reportId, caseKeyId: ps.caseKeyId, chatEvidence: ps.chatEvidence }, true);
			}
			check(ps.comment);
			await this.abuseReportService.report([{
				targetUserId: targetUser.id,
				targetUserHost: targetUser.host,
				reporterId: me.id,
				reporterHost: null,
				comment: ps.comment,
			}]);
			return;
		});
	}
}

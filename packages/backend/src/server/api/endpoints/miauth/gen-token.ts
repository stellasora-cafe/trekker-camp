/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import type { AccessTokensRepository } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { agentRead, agentWrite } from '@/core/heartlink/agent-access.js';
import { check } from '@/core/heartlink/protocol.js';
import { paramDef as issue } from '../heartlink/agents/issue.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['auth'],

	requireCredential: true,

	secure: true,

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			tokenBindingId: { type: 'string', optional: true },
			token: {
				type: 'string',
				optional: false, nullable: false,
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		session: { type: 'string', nullable: true },
		name: { type: 'string', nullable: true },
		description: { type: 'string', nullable: true },
		iconUrl: { type: 'string', nullable: true },
		heartlinkDelegation: issue,
		permission: { type: 'array', uniqueItems: true, items: {
			type: 'string',
		} },
	},
	required: ['session', 'permission'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.accessTokensRepository)
		private accessTokensRepository: AccessTokensRepository,

		private idService: IdService,
		private notificationService: NotificationService,
		private agents: HeartlinkAgentService,
	) {
		super(meta, paramDef, async (ps, me) => {
			if (ps.permission.some(p => p === agentRead || p === agentWrite)) {
				check(ps.heartlinkDelegation && ps.session, 'scope');
				const issued = await this.agents.consent(me.id, ps.permission, ps.heartlinkDelegation, ps.name ?? null, ps.session);
				this.notificationService.createNotification(me.id, 'createToken', {});
				return { token: issued.token, tokenBindingId: issued.tokenBindingId };
			}
			// Generate access token
			const accessToken = secureRndstr(32);

			const now = new Date();

			const tokenBindingId = this.idService.gen(now.getTime());
			// Insert access token doc
			await this.accessTokensRepository.insert({
				id: tokenBindingId,
				lastUsedAt: now,
				session: ps.session,
				userId: me.id,
				token: accessToken,
				hash: accessToken,
				name: ps.name,
				description: ps.description,
				iconUrl: ps.iconUrl,
				permission: ps.permission,
			});

			// アクセストークンが生成されたことを通知
			this.notificationService.createNotification(me.id, 'createToken', {});

			return {
				token: accessToken,
			};
		});
	}
}

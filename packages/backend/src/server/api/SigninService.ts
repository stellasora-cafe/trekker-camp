/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import locales from 'i18n';
import { Inject, Injectable } from '@nestjs/common';
import * as Misskey from 'misskey-js';
import { DI } from '@/di-symbols.js';
import type { SigninsRepository, UserProfilesRepository } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import type { MiLocalUser } from '@/models/User.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { SigninEntityService } from '@/core/entities/SigninEntityService.js';
import { bindThis } from '@/decorators.js';
import { ClientSessionService, clientDeviceFromHeaders } from '@/core/ClientSessionService.js';
import { EmailService, resolveCampEmailLanguage } from '@/core/EmailService.js';
import { NotificationService } from '@/core/NotificationService.js';
import type { FastifyRequest, FastifyReply } from 'fastify';

@Injectable()
export class SigninService {
	constructor(
		@Inject(DI.signinsRepository)
		private signinsRepository: SigninsRepository,

		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,

		private clientSessionService: ClientSessionService,
		private signinEntityService: SigninEntityService,
		private emailService: EmailService,
		private notificationService: NotificationService,
		private idService: IdService,
		private globalEventService: GlobalEventService,
	) {
	}

	@bindThis
	public async signin(request: FastifyRequest, reply: FastifyReply, user: MiLocalUser) {
		setImmediate(async () => {
			this.notificationService.createNotification(user.id, 'login', {});

			const record = await this.signinsRepository.insertOne({
				id: this.idService.gen(),
				userId: user.id,
				ip: request.ip,
				headers: request.headers as any,
				success: true,
			});

			this.globalEventService.publishMainStream(user.id, 'signin', await this.signinEntityService.pack(record));

			const profile = await this.userProfilesRepository.findOneByOrFail({ userId: user.id });
			if (profile.email && profile.emailVerified) {
				const language = resolveCampEmailLanguage(request.headers['accept-language'], profile.lang);
				const mail = locales[language]._campEmail;
				this.emailService.sendEmail(profile.email, mail.signinTitle, `<p>${mail.signinBody}</p>`, mail.signinBody, language);
			}
		});

		const { token } = await this.clientSessionService.issue(user.id, request.url.startsWith('/api/client/') ? 'desktop' : 'web',
			clientDeviceFromHeaders(request.headers), request.ip, request.headers['user-agent'] ?? '');
		reply.code(200);
		return {
			finished: true,
			id: user.id,
			i: token,
		} satisfies Misskey.entities.SigninFlowResponse;
	}
}


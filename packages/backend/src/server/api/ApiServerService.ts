/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import multipart from '@fastify/multipart';
import { ModuleRef } from '@nestjs/core';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Config } from '@/config.js';
import type { InstancesRepository, AccessTokensRepository } from '@/models/_.js';
import { hashStructure, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { isCaseEndpoint, relayCaseRequest } from '@/core/heartlink/moderation-transport.js';
import { isAgent } from '@/core/heartlink/agent-access.js';
import { HeartlinkAgentDelegation } from '@/models/HeartlinkAgentDelegation.js';
import { DI } from '@/di-symbols.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { CaptchaService } from '@/core/CaptchaService.js';
import type { ValidateChallengeBody } from 'capjs-core';
import { RateLimiterService } from './RateLimiterService.js';
import { bindThis } from '@/decorators.js';
import { desktopUpdateRequired } from '../desktop-compatibility.js';
import endpoints from './endpoints.js';
import { registerDeveloperApi } from './developer-api.js';
import { ApiCallService, resolveApiEndpoint } from './ApiCallService.js';
import { SignupApiService } from './SignupApiService.js';
import { clientSessionErrors } from './client-session-errors.js';
import { SigninApiService } from './SigninApiService.js';
import type { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply, FastifySchema } from 'fastify';

const MULTIPART_MAX_FIELDS = 16;
const MULTIPART_MAX_FIELD_SIZE = 16 * 1024;

@Injectable()
export class ApiServerService {
	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.accessTokensRepository)
		private accessTokensRepository: AccessTokensRepository,

		private userEntityService: UserEntityService,
		private apiCallService: ApiCallService,
		private signupApiService: SignupApiService,
		private signinApiService: SigninApiService,
		private captchaService: CaptchaService,
		private rateLimiterService: RateLimiterService,
	) {
		//this.createServer = this.createServer.bind(this);
	}

	@bindThis
	public createServer(fastify: FastifyInstance, options: FastifyPluginOptions, done: (err?: Error) => void) {
		fastify.register(multipart, {
			limits: {
				fileSize: this.config.maxFileSize,
				files: 1,
				fields: MULTIPART_MAX_FIELDS,
				fieldSize: MULTIPART_MAX_FIELD_SIZE,
				parts: MULTIPART_MAX_FIELDS + 1,
			},
		});

		const parseJson = fastify.getDefaultJsonParser(fastify.initialConfig.onProtoPoisoning ?? 'error', fastify.initialConfig.onConstructorPoisoning ?? 'error');
		fastify.removeContentTypeParser('application/json');
		fastify.addContentTypeParser<string>('application/json', { parseAs: 'string' }, (request, body, done) => {
			if (body === '{}') done(null, {});
			else parseJson(request, body, done);
		});

		fastify.addHook('onRequest', (request, reply, done) => {
			reply.header('access-control-allow-origin', '*');
			if (request.method === 'OPTIONS') {
				const headers = request.headers;
				if (!headers.origin || !headers['access-control-request-method']) {
					reply.code(400).type('text/plain').send('Invalid Preflight Request');
					return;
				}
				reply.header('access-control-allow-methods', request.url.startsWith('/api/agent/v1/') ? 'GET,POST,DELETE' : 'GET,HEAD,POST');
				reply.header('vary', 'Access-Control-Request-Headers');
				const requestedHeaders = headers['access-control-request-headers'];
				if (requestedHeaders !== undefined) reply.header('access-control-allow-headers', requestedHeaders);
				reply.code(204).header('content-length', '0').send();
				return;
			}

			const url = request.url;
			const protocol = request.headers['x-camp-client'];
			const prefix = url[5];
			const native = prefix === 'c' && url.startsWith('/api/client/');
			if ((native && protocol !== 'desktop-v1') || (!native && protocol === 'desktop-v1') ||
				(protocol !== 'web-v1' && prefix === 's' && /^\/api\/(?:signin-flow|signup|signup-pending)(?:\?|$)/.test(url)) ||
				(protocol !== 'web-v1' && protocol !== 'third-party-v1' && (prefix === 'a' || prefix === 'm') &&
					/^\/api\/(?:app\/create|auth\/session\/|miauth\/)/.test(url))) {
				reply.code(403).send({ error: clientSessionErrors.clientProtocolRequired });
				return;
			}
			if (native) {
				const incompatible = desktopUpdateRequired(request.headers, this.config.version);
				if (incompatible) {
					reply.header('Cache-Control', 'no-store').code(426).send(incompatible);
					return;
				}
			}
			reply.header('Cache-Control', 'private, max-age=0, must-revalidate');
			done();
		});
		const preflightSchema: FastifySchema & { hide: boolean } = { hide: true };
		fastify.options('*', { schema: preflightSchema }, (request, reply) => reply.callNotFound());

		type ApiRequest = { Body: Record<string, unknown>; Querystring: Record<string, unknown> };
		const handlers = new Map<string, (request: FastifyRequest<ApiRequest>, reply: FastifyReply) => void | Promise<void | FastifyReply>>();
		const resolvedEndpoints = new Map(endpoints.map(endpoint => {
			return [endpoint.name, resolveApiEndpoint({
				...endpoint,
				exec: this.moduleRef.get('ep:' + endpoint.name, { strict: false }).exec,
			})] as const;
		}));
		registerDeveloperApi(fastify, name => {
			const ep = resolvedEndpoints.get(name);
			if (!ep) throw new Error('Unknown developer API endpoint: ' + name);
			return (request, reply, params) => this.apiCallService.handleRequest(ep, request, reply, params, true);
		});
		for (const ep of resolvedEndpoints.values()) {
			const { allowGet, requireFile } = ep.meta;
			const isReportAbuse = ep.name === 'users/report-abuse';
			const isCaseCandidate = isCaseEndpoint(ep.name, { encryptionVersion: 1 });
			const handler = (request: FastifyRequest<ApiRequest>, reply: FastifyReply) => {
				if ((request.method === 'GET' || request.method === 'HEAD') && !allowGet) {
					reply.code(405).send();
					return;
				}
				if (isCaseCandidate && (!isReportAbuse || request.body?.encryptionVersion === 1 || Boolean(request.body?.operation))) return relayCaseRequest(process.env.HEARTLINK_MODERATION_SOCKET, request, reply);
				if (requireFile) return this.apiCallService.handleMultipartRequest(ep, request, reply).then(() => reply);
				return this.apiCallService.handleRequest(ep, request, reply);
			};
			handlers.set(ep.name, handler);
			const evidence = isReportAbuse || ep.name === 'heartlink/abuse-appeals/submit';
			fastify.route<ApiRequest>({
				method: ['GET', 'POST'],
				url: '/' + ep.name,
				handler,
				bodyLimit: evidence ? 3 * 1024 * 1024 : 1024 * 1024,
				schema: ep.name === 'ping' ? { response: { 200: ep.meta.res } } : undefined,
			});
			if (evidence) fastify.route<ApiRequest>({ method: ['GET', 'POST'], url: '/client/' + ep.name, bodyLimit: 3 * 1024 * 1024, handler });
		}

		// Share endpoint handlers without duplicating the full Fastify route tree.
		// Keep the original URL so protocol, session and version checks remain intact.
		fastify.route<ApiRequest & { Params: { '*': string } }>({
			method: ['GET', 'POST'],
			url: '/client/*',
			bodyLimit: 1024 * 1024,
			handler: (request, reply) => {
				const handler = handlers.get(request.params['*']);
				if (!handler) {
					reply.code(404).send({ error: {
						message: 'Unknown API endpoint.', code: 'UNKNOWN_API_ENDPOINT',
						id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1', kind: 'client',
					} });
					return;
				}
				return handler(request, reply);
			},
		});

		for (const apiPrefix of ['', '/client']) {
			fastify.post(apiPrefix + '/cap/challenge', async (request, reply) => {
				const limited = await this.rateLimiterService.limit({ key: 'cap-challenge', duration: 60000, max: 30 }, request.ip);
				if (limited) return reply.code(429).send({ success: false });
				return this.captchaService.capChallenge();
			});
			fastify.post<{ Body: ValidateChallengeBody }>(apiPrefix + '/cap/redeem', { bodyLimit: 65536 }, async (request, reply) => {
				const limited = await this.rateLimiterService.limit({ key: 'cap-redeem', duration: 60000, max: 30 }, request.ip);
				if (limited) return reply.code(429).send({ success: false });
				if (!request.body || typeof request.body.token !== 'string' || !Array.isArray(request.body.solutions)) {
					return reply.code(400).send({ success: false });
				}
				return this.captchaService.capRedeem(request.body);
			});

			fastify.post<{
				Body: {
					username: string;
					password: string;
					host?: string;
					invitationCode?: string;
					phoneChallengeId?: string;
					phoneCode?: string;
					emailChallengeId?: string;
					emailCode?: string;
					'hcaptcha-response'?: string;
					'g-recaptcha-response'?: string;
					'turnstile-response'?: string;
					'm-captcha-response'?: string;
					'testcaptcha-response'?: string;
					'cap-token'?: string;
				}
			}>(apiPrefix + '/signup', (request, reply) => this.signupApiService.signup(request, reply));

			fastify.post<{
				Body: {
					username: string;
					password?: string;
					token?: string;
					credential?: AuthenticationResponseJSON;
					'hcaptcha-response'?: string;
					'g-recaptcha-response'?: string;
					'turnstile-response'?: string;
					'm-captcha-response'?: string;
					'testcaptcha-response'?: string;
					'cap-token'?: string;
				};
			}>(apiPrefix + '/signin-flow', (request, reply) => this.signinApiService.signin(request, reply));

			fastify.post<{ Body: { code: string; } }>(apiPrefix + '/signup-pending', (request, reply) => this.signupApiService.signupPending(request, reply));
		}

		fastify.get('/v1/instance/peers', async (request, reply) => {
			const instances = await this.instancesRepository.find({
				select: { host: true },
				where: {
					suspensionState: 'none',
				},
			});

			return instances.map(instance => instance.host);
		});

		fastify.post<{ Params: { session: string; } }>('/miauth/:session/check', async (request, reply) => {
			const token = await this.accessTokensRepository.findOneBy({
				session: request.params.session,
			});

			if (token && token.session != null && !token.fetched) {
				const claimed = await this.accessTokensRepository.update({ id: token.id, fetched: false }, { fetched: true });
				if (!claimed.affected) return { ok: false };
				const agent = isAgent(token) && await this.accessTokensRepository.manager.findOneBy(HeartlinkAgentDelegation, { tokenBindingId: token.id });
				if (isAgent(token) && (!agent || agent.revokedAt || agent.expiresAt.getTime() <= Date.now())) return { ok: false };

				return {
					ok: true,
					...(agent ? { tokenBindingId: token.id, refreshHandle: toBase64Url(hashStructure(['agent-refresh', token.token, agent.delegationId])), expiresAt: agent.expiresAt.getTime() } : {}),
					token: token.token,
					user: await this.userEntityService.pack(token.userId, null, { schema: 'UserDetailedNotMe' }),
				};
			} else {
				return {
					ok: false,
				};
			}
		});

		fastify.route({
			method: ['GET', 'POST'],
			url: '/clear-browser-cache',
			handler: (request, reply) => {
				if (['GET', 'POST'].includes(request.method)) {
					reply.header('Clear-Site-Data', '"cache", "prefetchCache", "prerenderCache", "executionContexts"');
					reply.code(204);
					reply.send();
				} else {
					reply.code(405);
					reply.send();
				}
			},
		});

		// Make sure any unknown path under /api returns HTTP 404 Not Found,
		// because otherwise ClientServerService will return the base client HTML
		// page with HTTP 200.
		fastify.get('/*', (request, reply) => {
			reply.code(404);
			// Mock ApiCallService.send's error handling
			reply.send({
				error: {
					message: 'Unknown API endpoint.',
					code: 'UNKNOWN_API_ENDPOINT',
					id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1',
					kind: 'client',
				},
			});
		});

		done();
	}
}

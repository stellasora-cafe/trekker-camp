/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import cors from '@fastify/cors';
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
import { ApiCallService } from './ApiCallService.js';
import { SignupApiService } from './SignupApiService.js';
import { clientSessionErrors } from './client-session-errors.js';
import { SigninApiService } from './SigninApiService.js';
import type { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';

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
		fastify.register(cors, {
			origin: '*',
		});

		fastify.register(multipart, {
			limits: {
				fileSize: this.config.maxFileSize,
				files: 1,
			},
		});

		fastify.addHook('onRequest', async (request, reply) => {
			if (request.method === 'OPTIONS') return;
			const path = request.url.split('?')[0];
			const protocol = request.headers['x-camp-client'];
			const native = path.startsWith('/api/client/');
			const signIn = /^\/api\/(?:client\/)?(?:signin-flow|signup|signup-pending)$/.test(path);
			const authorization = /^\/api\/(?:app\/create|auth\/session\/|miauth\/)/.test(path);
			if ((native && protocol !== 'desktop-v1') || (!native && protocol === 'desktop-v1') ||
				(signIn && protocol !== (native ? 'desktop-v1' : 'web-v1')) ||
				(authorization && protocol !== 'web-v1' && protocol !== 'third-party-v1')) {
				return reply.code(403).send({ error: clientSessionErrors.clientProtocolRequired });
			}
			if (native) {
				const incompatible = desktopUpdateRequired(request.headers, this.config.version);
				if (incompatible) return reply.header('Cache-Control', 'no-store').code(426).send(incompatible);
			}
		});

		// Prevent cache
		fastify.addHook('onRequest', (request, reply, done) => {
			reply.header('Cache-Control', 'private, max-age=0, must-revalidate');
			done();
		});

		type ApiRequest = { Body: Record<string, unknown>; Querystring: Record<string, unknown> };
		const handlers = new Map<string, (request: FastifyRequest<ApiRequest>, reply: FastifyReply) => Promise<FastifyReply>>();
		const resolvedEndpoints = new Map(endpoints.map(endpoint => {
			return [endpoint.name, {
				name: endpoint.name,
				meta: endpoint.meta,
				params: endpoint.params,
				exec: this.moduleRef.get('ep:' + endpoint.name, { strict: false }).exec,
			}] as const;
		}));
		registerDeveloperApi(fastify, name => {
			const ep = resolvedEndpoints.get(name);
			if (!ep) throw new Error('Unknown developer API endpoint: ' + name);
			return (request, reply, params) => this.apiCallService.handleRequest(ep, request, reply, params, true);
		});
		for (const ep of resolvedEndpoints.values()) {
			const handler = async (request: FastifyRequest<ApiRequest>, reply: FastifyReply) => {
				if (request.method === 'GET' && !ep.meta.allowGet) return reply.code(405).send();
				if (isCaseEndpoint(ep.name, request.body)) return relayCaseRequest(process.env.HEARTLINK_MODERATION_SOCKET, request, reply);
				if (ep.meta.requireFile) {
					await this.apiCallService.handleMultipartRequest(ep, request, reply);
				} else {
					await this.apiCallService.handleRequest(ep, request, reply);
				}
				return reply;
			};
			handlers.set(ep.name, handler);
			const evidence = ['users/report-abuse', 'heartlink/abuse-appeals/submit'].includes(ep.name);
			fastify.all<ApiRequest>('/' + ep.name, { bodyLimit: evidence ? 3 * 1024 * 1024 : 1024 * 1024 }, handler);
			if (evidence) fastify.all<ApiRequest>('/client/' + ep.name, { bodyLimit: 3 * 1024 * 1024 }, handler);
		}

		// Share endpoint handlers without duplicating the full Fastify route tree.
		// Keep the original URL so protocol, session and version checks remain intact.
		fastify.all<ApiRequest & { Params: { '*': string } }>('/client/*', { bodyLimit: 1024 * 1024 }, async (request, reply) => {
			const handler = handlers.get(request.params['*']);
			if (!handler) {
				return reply.code(404).send({ error: {
					message: 'Unknown API endpoint.', code: 'UNKNOWN_API_ENDPOINT',
					id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1', kind: 'client',
				} });
			}
			return handler(request, reply);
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

		fastify.all('/clear-browser-cache', (request, reply) => {
			if (['GET', 'POST'].includes(request.method)) {
				reply.header('Clear-Site-Data', '"cache", "prefetchCache", "prerenderCache", "executionContexts"');
				reply.code(204);
				reply.send();
			} else {
				reply.code(405);
				reply.send();
			}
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

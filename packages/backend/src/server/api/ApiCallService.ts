/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileTypeFromFile } from 'file-type';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as stream from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import { getIpHash } from '@/misc/get-ip-hash.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type Logger from '@/logger.js';
import type { MiMeta, UserIpsRepository } from '@/models/_.js';
import { createTemp } from '@/misc/create-temp.js';
import { bindThis } from '@/decorators.js';
import { RoleService } from '@/core/RoleService.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { isAgent } from '@/core/heartlink/agent-access.js';
import { check } from '@/core/heartlink/protocol.js';
import { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import type { Config } from '@/config.js';
import { ApiError, federationDisabled } from './error.js';
import { RateLimiterService } from './RateLimiterService.js';
import type { Redis } from 'ioredis';
import { recordAgentUsage } from './agent-usage.js';
import { ApiLoggerService } from './ApiLoggerService.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import type { Readable } from 'node:stream';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { MultipartFile } from '@fastify/multipart';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { IEndpoint } from './endpoints.js';

type ApiEndpoint = IEndpoint & { exec: any };
type ApiRequest = FastifyRequest<{ Body: Record<string, unknown> | undefined, Querystring: Record<string, unknown> }>;

export function resolveApiEndpoint(endpoint: ApiEndpoint) {
	const { name, meta } = endpoint;
	const isSensitiveNoStore = name.startsWith('game-profiles/') || name === 'users/report-abuse' || name.startsWith('heartlink/') || name.startsWith('admin/heartlink/');
	const isFederationDisabled = name.startsWith('ap/') || name.startsWith('federation/') ||
		name.startsWith('admin/federation/') || name.startsWith('admin/relays/') ||
		name === 'admin/emoji/copy' || name === 'admin/emoji/list-remote' || name === 'i/move';
	return {
		...endpoint,
		spanName: 'API: ' + name,
		rateLimit: meta.limit ? { ...meta.limit, key: meta.limit.key ?? name } : undefined,
		cacheControl: meta.cacheSec ? 'public, max-age=' + meta.cacheSec : undefined,
		isSensitiveNoStore,
		redactRequestOnError: isSensitiveNoStore || name.startsWith('chat/messages/') || name.startsWith('chat/rooms/'),
		isFederationDisabled,
		isGuestPing: name === 'ping' &&
			!meta.requireFile && !meta.secure && !meta.limit && !meta.requireCredential &&
			!meta.requireModerator && !meta.requireAdmin && meta.requiredRolePolicy == null,
		isFileDownload: name === 'heartlink/files/download',
	};
}

type ResolvedApiEndpoint = ReturnType<typeof resolveApiEndpoint>;

/** IPの記録済みかどうかを覚えておくユーザー数の上限 */
const MAX_USER_IP_HISTORIES = 10_000;
/** 1ユーザーあたりに覚えておくIP数の上限 */
const MAX_IPS_PER_USER = 32;

const accessDenied = {
	message: 'Access denied.',
	code: 'ACCESS_DENIED',
	id: '56f35758-7dd5-468b-8439-5d6fb8ec9b8e',
};

const MULTIPART_LIMIT_ERROR_CODES = new Set(['FST_PARTS_LIMIT', 'FST_FIELDS_LIMIT', 'FST_FILES_LIMIT']);

function getMultipartErrorStatusCode(err: unknown): 400 | 413 {
	const code = typeof err === 'object' && err != null && 'code' in err ? err.code : null;
	return typeof code === 'string' && MULTIPART_LIMIT_ERROR_CODES.has(code) ? 413 : 400;
}

/**
 * multipartのpartを一時ファイルへ書き出す。
 * クライアントの問題により書き出しできなかった場合はエラーを返し、サーバーの問題により書き出しできなかった場合は例外を投げる。
 *
 * ここで `stream.pipeline()` を使ってはいけない。EOFをpush済みだが 'end' はまだ発火していない状態のままdestroyされた
 * readableに対し、`stream.pipeline()` は発火しない 'end' を待ち続けるため
 */
async function writeMultipartFileToTemp(file: Readable, path: string): Promise<Error | null> {
	const dest = fs.createWriteStream(path);

	// 片方が失敗するともう片方は完了しなくなるため、先に失敗した側だけを原因として記録する
	let failed = false;
	const reading = stream.finished(file, { writable: false }).then(() => null, (err: Error) => {
		if (failed) return null; // 書き込み側の失敗に巻き込まれた
		failed = true;
		return err;
	});
	const writing = stream.finished(dest, { readable: false }).then(() => null, (err: Error) => {
		if (failed) return null; // 読み込み側の失敗に巻き込まれた
		failed = true;
		file.destroy(); // partを待ち続けても意味がないので破棄
		return err;
	});

	// end: falseにして、書き込み側を終わらせるのはpartの決着を見届けてから自分で行う。
	// pipe()任せの自動end()はpartが 'end' を発火しないままdestroyされると呼ばれず、
	// 書き込み側が永久に完了しない (空のpartの直後にlimitへ達した場合など)
	file.pipe(dest, { end: false });

	const readError = await reading;
	if (failed) {
		file.destroy();
		dest.destroy();
	} else {
		dest.end();
	}
	const writeError = await writing;

	if (readError != null) return readError;
	if (writeError != null) throw writeError;
	return null;
}

@Injectable()
export class ApiCallService implements OnApplicationShutdown {
	private logger: Logger;
	private userIpHistories: Map<MiUser['id'], Set<string>>;
	private userIpHistoriesClearIntervalId: NodeJS.Timeout;

	constructor(
		@Inject(DI.redis)
		private redis: Redis,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.userIpsRepository)
		private userIpsRepository: UserIpsRepository,

		private authenticateService: AuthenticateService,
		private rateLimiterService: RateLimiterService,
		private roleService: RoleService,
		private apiLoggerService: ApiLoggerService,
		private telemetryService: TelemetryService,
		private agents: HeartlinkAgentService,
	) {
		this.logger = this.apiLoggerService.logger;
		this.userIpHistories = new Map<MiUser['id'], Set<string>>();

		this.userIpHistoriesClearIntervalId = setInterval(() => {
			this.userIpHistories.clear();
		}, 1000 * 60 * 60);
		this.userIpHistoriesClearIntervalId.unref?.();
	}

	#sendApiError(reply: FastifyReply, err: ApiError): void {
		let statusCode = err.httpStatusCode;
		if (err.httpStatusCode === 401) {
			reply.header('WWW-Authenticate', 'Bearer realm="Misskey"');
		} else if (['RATE_LIMIT_EXCEEDED', 'SMS_DAILY_LIMIT_EXCEEDED'].includes(err.code)) {
			const info: unknown = err.info;
			const unixEpochInSeconds = Date.now();
			if (typeof(info) === 'object' && info && 'resetMs' in info && typeof(info.resetMs) === 'number') {
				const cooldownInSeconds = Math.ceil((info.resetMs - unixEpochInSeconds) / 1000);
				// もしかするとマイナスになる可能性がなくはないのでマイナスだったら0にしておく
				reply.header('Retry-After', Math.max(cooldownInSeconds, 0).toString(10));
			} else {
				this.logger.warn(`rate limit information has unexpected type ${typeof(err.info?.reset)}`);
			}
		} else if (err.kind === 'client') {
			reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="invalid_request", error_description="${err.message}"`);
			statusCode = statusCode ?? 400;
		} else if (err.kind === 'permission') {
			// (ROLE_PERMISSION_DENIEDは関係ない)
			if (err.code === 'PERMISSION_DENIED') {
				reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="insufficient_scope", error_description="${err.message}"`);
			}
			statusCode = statusCode ?? 403;
		} else if (!statusCode) {
			statusCode = 500;
		}
		this.send(reply, statusCode, err);
	}

	#sendAuthenticationError(reply: FastifyReply, err: unknown): void {
		if (err instanceof AuthenticationError) {
			const message = 'Authentication failed. Please ensure your token is correct.';
			reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="invalid_token", error_description="${message}"`);
			this.send(reply, 401, new ApiError({
				message: 'Authentication failed. Please ensure your token is correct.',
				code: 'AUTHENTICATION_FAILED',
				id: 'b0a7f5f8-dc2f-4171-b91f-de88ad238e14',
			}));
		} else {
			this.send(reply, 500, new ApiError());
		}
	}

	#onExecError(ep: ResolvedApiEndpoint, data: any, err: Error, userId?: MiUser['id']): never {
		if (err instanceof ApiError || err instanceof AuthenticationError) {
			throw err;
		} else {
			const errId = randomUUID();
			if (ep.redactRequestOnError) {
				this.logger.write({ level: 'error', eventName: 'api.endpoint.failed', message: 'Sensitive request failed.',
					attributes: { 'api.endpoint': ep.name, 'error.id': errId, 'error.type': err.name } });
				throw new ApiError(null, { e: { id: errId } });
			}
			this.logger.write({
				level: 'error',
				eventName: 'api.endpoint.failed',
				message: `Internal error occurred in ${ep.name}: ${err.message}`,
				attributes: {
					'api.endpoint': ep.name,
					'error.id': errId,
					'api.params': data,
				},
				error: err,
			});

			this.telemetryService.captureMessage(`Internal error occurred in ${ep.name}: ${err.message}`, {
				level: 'error',
				userId,
				extra: {
					ep: ep.name,
					e: {
						message: err.message,
						code: err.name,
						stack: err.stack,
						id: errId,
					},
				},
			});

			throw new ApiError(null, {
				e: {
					message: err.message,
					code: err.name,
					id: errId,
				},
			});
		}
	}

	public handleRequest(
		ep: ResolvedApiEndpoint,
		request: ApiRequest,
		reply: FastifyReply,
		body = request.method === 'GET' ? request.query : request.body,
		agentRequest = false,
	): void | Promise<void> {
		if (ep.isSensitiveNoStore) reply.header('Cache-Control', 'no-store');
		// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1 (case sensitive)
		const token = request.headers.authorization?.startsWith('Bearer ')
			? request.headers.authorization.slice(7)
			: body?.['i'];
		if (token != null && typeof token !== 'string') {
			reply.code(400).send();
			return;
		}

		const clientApi = request.url.startsWith('/api/client/');
		if (token == null && !agentRequest && !clientApi) {
			if ('x-camp-session-id' in request.headers) delete request.headers['x-camp-session-id'];
			if (ep.isGuestPing && request.method === 'POST' && !this.telemetryService.tracingEnabled) {
				return this.#handleGuestPing(ep, reply, body);
			}
			return this.#handleGuestRequest(ep, request, reply, body);
		}
		return this.#handleAuthenticatedRequest(ep, request, reply, body, token, agentRequest, clientApi);
	}

	#handleGuestRequest(ep: ResolvedApiEndpoint, request: ApiRequest, reply: FastifyReply, body: unknown): Promise<void> {
		return this.telemetryService.startSpan(ep.spanName, async () => {
			try {
				const res = await this.call(ep, null, null, body, null, request);
				this.#sendResult(ep, request, reply, res, true);
			} catch (err) {
				this.#sendGuestError(reply, err);
			}
		});
	}

	#handleAuthenticatedRequest(ep: ResolvedApiEndpoint, request: ApiRequest, reply: FastifyReply, body: unknown,
		token: string | null | undefined, agentRequest: boolean, clientApi: boolean): Promise<void> {
		return this.telemetryService.startSpan(ep.spanName, () => (agentRequest
			? this.authenticateService.authenticateAgent(token)
			: this.authenticateService.authenticate(token, request.headers['x-camp-client'] as string | undefined, clientApi)
		).then(async ([user, app, sessionId]) => {
			if (agentRequest && user) {
				const time = Date.now();
				reply.raw.once('finish', () => {
					void recordAgentUsage(this.redis, user.id, ep.name, reply.statusCode, time)
						.catch(err => this.logger.warn('Failed to record Agent usage: ' + err.message));
				});
				const limit = await this.rateLimiterService.limit({ key: 'agent-v1', max: 60, duration: 60000 }, user.id, 1, true);
				if (limit) {
					this.#sendApiError(reply, new ApiError({
						code: 'RATE_LIMIT_EXCEEDED', message: 'Agent API rate limit exceeded.',
						id: '6f52792f-1010-413b-83ae-b00f8efa2c42', httpStatusCode: 429,
					}, limit.info));
					return;
				}
			}
			if ('x-camp-session-id' in request.headers) delete request.headers['x-camp-session-id'];
			if (sessionId) request.headers['x-camp-session-id'] = sessionId;
			const call = this.call(ep, user, app, body, null, request, agentRequest)
				.then(res => this.#sendResult(ep, request, reply, res, !token && !user))
				.catch((err: ApiError) => this.#sendApiError(reply, err));

			if (user) {
				this.logIp(request, user);
			}

			return call;
		}).catch(err => {
			this.#sendAuthenticationError(reply, err);
		}));
	}

	#sendResult(ep: ResolvedApiEndpoint, request: ApiRequest, reply: FastifyReply, res: any, isGuest: boolean): void {
		if (ep.isFileDownload) {
			reply.type('application/octet-stream').send(Buffer.from(res, 'base64url'));
			return;
		}
		if (request.method === 'GET' && ep.cacheControl && isGuest) reply.header('Cache-Control', ep.cacheControl);
		this.send(reply, res);
	}

	#handleGuestPing(ep: ResolvedApiEndpoint, reply: FastifyReply, body: unknown): void | Promise<void> {
		try {
			const result = ep.exec(body, null, null);
			if (result instanceof Promise) {
				return result.then(res => this.send(reply, res), (err: Error) => this.#onExecError(ep, body, err))
					.catch(err => this.#sendGuestError(reply, err));
			}
			this.send(reply, result);
		} catch (err) {
			this.#sendGuestError(reply, err);
		}
	}

	#sendGuestError(reply: FastifyReply, err: unknown): void {
		try {
			this.#sendApiError(reply, err as ApiError);
		} catch (sendError) {
			this.#sendAuthenticationError(reply, sendError);
		}
	}

	@bindThis
	public async handleMultipartRequest(
		ep: ResolvedApiEndpoint,
		request: FastifyRequest<{ Body: Record<string, unknown>, Querystring: Record<string, unknown> }>,
		reply: FastifyReply,
	): Promise<void> {
		const files = request.files();
		let first: IteratorResult<MultipartFile>;
		try {
			first = await files.next();
		} catch (err) {
			reply.code(getMultipartErrorStatusCode(err));
			reply.send();
			return;
		}
		if (first.done) {
			reply.code(400);
			reply.send();
			return;
		}
		const multipartData = first.value;
		const [path, cleanup] = await createTemp();

		try {
			const multipartError = await writeMultipartFileToTemp(multipartData.file, path);

			// multipartを読み切れなかった場合
			// クライアント起因なので400
			if (multipartError != null) {
				this.logger.debug(`Failed to read the multipart request body: ${multipartError.message}`);
				reply.code(400);
				reply.send();
				return;
			}

			// ファイルサイズが制限を超えていた場合
			// truncated はストリームを読み切ってからでないと機能しないため、書き出しより後にある必要がある
			if (multipartData.file.truncated) {
				reply.code(413);
				reply.send();
				return;
			}

			// ファイルの後に送られたフィールドも受信してから検査する
			try {
				const rest = await files.next();
				if (!rest.done) {
					rest.value.file.resume();
					reply.code(413);
					reply.send();
					return;
				}
			} catch (err) {
				reply.code(getMultipartErrorStatusCode(err));
				reply.send();
				return;
			}

			// フィールド名・値がサイズ制限を超えて切り詰められていた場合
			const truncatedField = Object.values(multipartData.fields)
				.flatMap(v => v == null ? [] : Array.isArray(v) ? v : [v])
				.some(v => v.type === 'field' && (v.fieldnameTruncated || v.valueTruncated));
			if (truncatedField) {
				reply.code(413);
				reply.send();
				return;
			}

			const fields = {} as Record<string, unknown>;
			for (const [k, v] of Object.entries(multipartData.fields)) {
				fields[k] = typeof v === 'object' && 'value' in v ? v.value : undefined;
			}

			// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1 (case sensitive)
			const token = request.headers.authorization?.startsWith('Bearer ')
				? request.headers.authorization.slice(7)
				: fields['i'];
			if (token != null && typeof token !== 'string') {
				reply.code(400).send();
				return;
			}

			return await this.telemetryService.startSpan(ep.spanName, () => this.authenticateService.authenticate(token, request.headers['x-camp-client'] as string | undefined, request.url.startsWith('/api/client/')).then(([user, app, sessionId]) => {
				if ('x-camp-session-id' in request.headers) delete request.headers['x-camp-session-id'];
				if (sessionId) request.headers['x-camp-session-id'] = sessionId;
				const call = this.call(ep, user, app, fields, {
					name: multipartData.filename,
					path: path,
				}, request).then((res) => {
					this.send(reply, res);
				}).catch((err: ApiError) => {
					this.#sendApiError(reply, err);
				});

				if (user) {
					this.logIp(request, user);
				}

				return call;
			}).catch(err => {
				this.#sendAuthenticationError(reply, err);
			}));
		} finally {
			cleanup();
		}
	}

	private send(reply: FastifyReply, x?: any, y?: ApiError) {
		if (x == null) {
			reply.code(204);
			reply.send();
		} else if (typeof x === 'number' && y) {
			reply.code(x);
			reply.send({
				error: {
					message: y!.message,
					code: y!.code,
					id: y!.id,
					kind: y!.kind,
					...(y!.info ? { info: y!.info } : {}),
				},
			});
		} else {
			// 文字列を返す場合は、JSON.stringify通さないとJSONと認識されない
			reply.send(typeof x === 'string' ? JSON.stringify(x) : x);
		}
	}

	@bindThis
	private logIp(request: FastifyRequest, user: MiLocalUser) {
		if (!this.meta.enableIpLogging) return;
		const ip = request.ip;
		let ips = this.userIpHistories.get(user.id);
		if (ips?.has(ip)) return;

		// 1時間ごとに全てクリアするが、その間もアクティブなユーザー数やIP数に比例して増え続けないよう上限を設ける。
		// (userId, ip) のユニーク制約とorIgnoreにより記録内容は重複しない
		if (ips == null) {
			if (this.userIpHistories.size >= MAX_USER_IP_HISTORIES) {
				const oldest = this.userIpHistories.keys().next();
				if (!oldest.done) this.userIpHistories.delete(oldest.value);
			}
			ips = new Set();
			this.userIpHistories.set(user.id, ips);
		} else if (ips.size >= MAX_IPS_PER_USER) {
			const oldest = ips.values().next();
			if (!oldest.done) ips.delete(oldest.value);
		}
		ips.add(ip);

		try {
			this.userIpsRepository.createQueryBuilder().insert().values({
				createdAt: new Date(),
				userId: user.id,
				ip: ip,
			}).orIgnore(true).execute();
		} catch {
		}
	}

	@bindThis
	private async call(
		ep: ResolvedApiEndpoint,
		user: MiLocalUser | null | undefined,
		token: MiAccessToken | null | undefined,
		data: any,
		file: {
			name: string;
			path: string;
		} | null,
		request: ApiRequest,
		agentRequest = false,
	) {
		const isSecure = user != null && token == null;
		if (ep.isFederationDisabled || (ep.name === 'i/update' && data.alsoKnownAs !== undefined)) {
			throw new ApiError(federationDisabled);
		}

		const delegated = isAgent(token);
		if (delegated) {
			check(user && !user.isSuspended, 'scope');
			if (ep.name === 'heartlink/agents/challenge' || ep.name === 'heartlink/agents/token-refresh') {
				check(token!.id === data?.tokenBindingId, 'scope');
			} else await this.agents.authorize(token!, request.method, ep.name, data ?? {});
		}

		if (ep.meta.secure && !isSecure && !delegated) {
			throw new ApiError(accessDenied);
		}

		if (ep.rateLimit) {
			let limitActor: string | null = null;
			if (user) {
				limitActor = user.id;
			} else if (this.config.enableIpRateLimit) {
				if (process.env.NODE_ENV === 'production' && (request.ip === '::1' || request.ip === '127.0.0.1')) {
					this.logger.warn('Recieved API request from localhost IP address for rate limiting in production environment. This is likely due to an improper trustProxy setting in the config file.');
				}

				limitActor = getIpHash(request.ip);
			}

			const factor = user ? (await this.roleService.getUserPolicies(user.id)).rateLimitFactor : 1;
			if (limitActor != null && factor > 0) {
				const rateLimit = await this.rateLimiterService.limit(ep.rateLimit, limitActor, factor);
				if (rateLimit != null) {
					throw new ApiError({
						message: 'Rate limit exceeded. Please try again later.',
						code: 'RATE_LIMIT_EXCEEDED',
						id: 'd5826d14-3982-4d2e-8011-b9e9f02499ef',
						httpStatusCode: 429,
					}, rateLimit.info);
				}
			}
		}

		if (ep.meta.requireCredential || ep.meta.requireModerator || ep.meta.requireAdmin) {
			if (user == null) {
				throw new ApiError({
					message: 'Credential required.',
					code: 'CREDENTIAL_REQUIRED',
					id: '1384574d-a912-4b81-8601-c7b1c4085df1',
					httpStatusCode: 401,
				});
			} else if (user!.isSuspended) {
				throw new ApiError({
					message: 'Your account has been suspended.',
					code: 'YOUR_ACCOUNT_SUSPENDED',
					kind: 'permission',
					id: 'a8c724b3-6e9c-4b46-b1a8-bc3ed6258370',
				});
			}
		}

		if (ep.meta.prohibitMoved) {
			if (user?.movedToUri) {
				throw new ApiError({
					message: 'You have moved your account.',
					code: 'YOUR_ACCOUNT_MOVED',
					kind: 'permission',
					id: '56f20ec9-fd06-4fa5-841b-edd6d7d4fa31',
				});
			}
		}

		if ((ep.meta.requireModerator || ep.meta.requireAdmin) && (this.meta.rootUserId !== user!.id)) {
			const myRoles = await this.roleService.getUserRoles(user!.id);
			if (ep.meta.requireModerator && !myRoles.some(r => r.isModerator || r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to a moderator role.',
					code: 'ROLE_PERMISSION_DENIED',
					kind: 'permission',
					id: 'd33d5333-db36-423d-a8f9-1a2b9549da41',
				});
			}
			if (ep.meta.requireAdmin && !myRoles.some(r => r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to an administrator role.',
					code: 'ROLE_PERMISSION_DENIED',
					kind: 'permission',
					id: 'c3d38592-54c0-429d-be96-5636b0431a61',
				});
			}
		}

		// 未ログイン時は既定ポリシーで判定
		if (ep.meta.requiredRolePolicy != null && (user == null || this.meta.rootUserId !== user.id)) {
			const myRoles = user != null ? await this.roleService.getUserRoles(user.id) : [];
			const policies = await this.roleService.getUserPolicies(user?.id ?? null);
			if (!policies[ep.meta.requiredRolePolicy] && !myRoles.some(r => r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to a required role.',
					code: 'ROLE_PERMISSION_DENIED',
					kind: 'permission',
					id: '7f86f06f-7e15-4057-8561-f4b6d4ac755a',
				});
			}
		}

		if (token && !delegated && ((ep.meta.kind && !token.permission.some(p => p === ep.meta.kind))
			|| (!ep.meta.kind && (ep.meta.requireCredential || ep.meta.requireModerator || ep.meta.requireAdmin)))) {
			throw new ApiError({
				message: 'Your app does not have the necessary permissions to use this endpoint.',
				code: 'PERMISSION_DENIED',
				kind: 'permission',
				id: '1370e5b7-d4eb-4566-bb1d-7748ee6a1838',
			});
		}

		if (agentRequest && user && ep.name === 'notes/create') {
			const { agentPostIntervalSec } = await this.roleService.getUserPolicies(user.id);
			const resetMs = await this.rateLimiterService.reserveAgentPost(user.id, agentPostIntervalSec);
			if (resetMs !== null) throw new ApiError({
				code: 'RATE_LIMIT_EXCEEDED', message: 'Agent posting limit exceeded.',
				id: '31f7e95a-a381-494d-8d16-b6450e5ef604', httpStatusCode: 429,
			}, { resetMs });
		}

		if (agentRequest && ep.name === 'drive/files/create') {
			return this.uploadAgentImage(request, (image) => ep.exec({}, user, token, image, request.ip, {}));
		}

		// Cast non JSON input
		if ((ep.meta.requireFile || request.method === 'GET') && ep.params.properties) {
			for (const k of Object.keys(ep.params.properties)) {
				const param = ep.params.properties![k];
				if (['boolean', 'number', 'integer'].includes(param.type ?? '') && typeof data[k] === 'string') {
					try {
						data[k] = JSON.parse(data[k]);
					} catch (_) {
						throw new ApiError({
							message: 'Invalid param.',
							code: 'INVALID_PARAM',
							id: '0b5f1631-7c1a-41a6-b399-cce335f34d85',
						}, {
							param: k,
							reason: `cannot cast to ${param.type}`,
						});
					}
				}
			}
		}

		// The API span starts in handleRequest/handleMultipartRequest so it also covers
		// authentication, rate limiting, and parameter validation.
		const result = ep.exec(data, user, token, file, request.ip, request.headers);
		try {
			return await result;
		} catch (err) {
			this.#onExecError(ep, data, err as Error, user?.id);
		}
	}

	private async uploadAgentImage(request: FastifyRequest, save: (file: { name: string; path: string }) => Promise<unknown>) {
		const invalid = new ApiError({
			code: 'INVALID_MEDIA', message: 'Send one PNG, JPEG, GIF or WebP image in the file field.',
			id: '73c59369-7e21-4ccd-a602-a398b947cdd8',
		});
		if (!request.isMultipart()) throw invalid;
		const directory = await fs.promises.mkdtemp(join(tmpdir(), 'camp-agent-'));
		const path = join(directory, 'image');
		try {
			let name: string | undefined;
			try {
				for await (const part of request.parts({ limits: { fields: 0, files: 1, parts: 2 } })) {
					if (part.type !== 'file' || part.fieldname !== 'file' || !part.filename || name) throw invalid;
					name = part.filename;
					const failure = await writeMultipartFileToTemp(part.file, path);
					if (part.file.truncated) throw new ApiError({
						code: 'MAX_FILE_SIZE_EXCEEDED', message: 'Image exceeds the upload size limit.',
						id: 'afb23d60-10f1-4586-b165-56d18326ede9', httpStatusCode: 413,
					});
					if (failure) throw invalid;
				}
			} catch (err) {
				if (err instanceof ApiError) throw err;
				if (err instanceof Error && 'code' in err && typeof err.code === 'string' && !err.code.startsWith('FST_')) throw err;
				throw invalid;
			}
			if (!name) throw invalid;
			const type = await fileTypeFromFile(path).catch((err: Error) => {
				if (err.name === 'EndOfStreamError') return undefined;
				throw err;
			});
			if (!type || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type.mime)) throw invalid;
			return await save({ name, path });
		} finally {
			await fs.promises.rm(directory, { recursive: true, force: true });
		}
	}

	@bindThis
	public dispose(): void {
		clearInterval(this.userIpHistoriesClearIntervalId);
	}

	@bindThis
	public onApplicationShutdown(signal?: string | undefined): void {
		this.dispose();
	}
}

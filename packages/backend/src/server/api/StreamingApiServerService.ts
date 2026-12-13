/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { listenAgent } from './stream/heartlink-agent.js';
import { isAgent } from '@/core/heartlink/agent-access.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { EventEmitter } from 'events';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import * as WebSocket from 'ws';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { desktopUpdateRequired } from '../desktop-compatibility.js';
import type { MiAccessToken } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import type { MiLocalUser } from '@/models/User.js';
import { UserService } from '@/core/UserService.js';
import { ClientSessionService } from '@/core/ClientSessionService.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import MainStreamConnection, { ConnectionRequest, TEXT_FRAME_OPTIONS } from './stream/Connection.js';
import type * as http from 'node:http';
import { ContextIdFactory, ModuleRef } from '@nestjs/core';

const HEARTBEAT_INTERVAL_MS = 1000 * 30;
const HEARTBEAT_TIMEOUT_MS = 1000 * 90;
const SESSION_REVOKED_FRAME = JSON.stringify({ type: 'clientSessionRevoked', body: {} });

/**
 * 接続ごとのチャンネル購読を共有 hub に直接登録し、切断時に漏れなく解除する軽量エミッター。
 * 全接続への O(N) ブロードキャストを避け、購読中チャンネルのみに O(購読者数) で配送する。
 */
class ScopedChannelEmitter extends EventEmitter {
	private readonly subscriptions = new Map<string | symbol, Set<(...args: any[]) => void>>();

	constructor(private readonly hub: EventEmitter) {
		super();
		this.setMaxListeners(0);
	}

	public override on(eventName: string | symbol, listener: (...args: any[]) => void): this {
		let set = this.subscriptions.get(eventName);
		if (!set) {
			set = new Set();
			this.subscriptions.set(eventName, set);
		}
		set.add(listener);
		this.hub.on(eventName, listener);
		return this;
	}

	public override addListener(eventName: string | symbol, listener: (...args: any[]) => void): this {
		return this.on(eventName, listener);
	}

	public override once(eventName: string | symbol, listener: (...args: any[]) => void): this {
		const wrapped = (...args: any[]) => {
			this.off(eventName, wrapped);
			listener(...args);
		};
		return this.on(eventName, wrapped);
	}

	public override off(eventName: string | symbol, listener: (...args: any[]) => void): this {
		const set = this.subscriptions.get(eventName);
		if (set) {
			set.delete(listener);
			if (set.size === 0) this.subscriptions.delete(eventName);
		}
		this.hub.off(eventName, listener);
		return this;
	}

	public override removeListener(eventName: string | symbol, listener: (...args: any[]) => void): this {
		return this.off(eventName, listener);
	}

	public override removeAllListeners(eventName?: string | symbol): this {
		if (eventName !== undefined) {
			const set = this.subscriptions.get(eventName);
			if (set) {
				for (const listener of set) {
					this.hub.off(eventName, listener);
				}
				this.subscriptions.delete(eventName);
			}
		} else {
			for (const [name, set] of this.subscriptions.entries()) {
				for (const listener of set) {
					this.hub.off(name, listener);
				}
			}
			this.subscriptions.clear();
		}
		return this;
	}
}

@Injectable()
export class StreamingApiServerService {
	#wss: WebSocket.WebSocketServer;
	#connections = new Map<WebSocket.WebSocket, number>();
	#cleanConnectionsIntervalId: NodeJS.Timeout | null = null;
	#activeUsers = new Map<MiLocalUser['id'], { connections: number; intervalId: NodeJS.Timeout; }>();
	#revocationListeners = new Map<MiLocalUser['id'], Set<(sessionId?: string) => void>>();
	#onRedisRawMessage: ((channel: string, data: string) => void) | null = null;

	constructor(
		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		private moduleRef: ModuleRef,
		private authenticateService: AuthenticateService,
		private clientSessionService: ClientSessionService,
		private usersService: UserService,
		private agents: HeartlinkAgentService,
		@Inject(DI.config)
		private config: Config,
	) {
	}

	@bindThis
	public attach(server: http.Server): void {
		this.#wss = new WebSocket.WebSocketServer({
			noServer: true,
			maxPayload: 1024 * 1024, // 1MiB
			perMessageDeflate: false,
		});

		const globalEv = new EventEmitter();
		globalEv.setMaxListeners(0);
		const channelHub = new EventEmitter();
		channelHub.setMaxListeners(0);
		const broadcastStreams = new Set<MainStreamConnection>();

		server.on('upgrade', async (request, socket, head) => {
			socket.on('error', () => {
				socket.destroy();
			});

			if (request.url == null) {
				socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
				socket.destroy();
				return;
			}

			const url = new URL(request.url, `http://${request.headers.host}`);
			if (url.pathname !== '/streaming' && url.pathname !== '/client-streaming') {
				socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
				socket.destroy();
				return;
			}
			const q = url.searchParams;
			const clientApi = url.pathname === '/client-streaming';
			if (clientApi) {
				const incompatible = desktopUpdateRequired(request.headers, this.config.version, q);
				if (incompatible) {
					const body = JSON.stringify(incompatible);
					socket.end(`HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
					return;
				}
			}
			const protocol = request.headers['x-camp-client'] as string | undefined ?? q.get('client') ?? undefined;

			let user: MiLocalUser | null = null;
			let app: MiAccessToken | null = null;
			let sessionId: string | undefined;

			// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1
			// Note that the standard WHATWG WebSocket API does not support setting any headers,
			// but non-browser apps may still be able to set it.
			const token = request.headers.authorization?.startsWith('Bearer ')
				? request.headers.authorization.slice(7)
				: q.get('i');

			try {
				[user, app, sessionId] = await this.authenticateService.authenticate(token, protocol, clientApi);

				if (user && !user.isSuspended && app && isAgent(app)) {
					const convId = q.get('convId');
					const agentProof = request.headers['x-heartlink-proof'] ?? q.get('agentProof');
					try {
						const { grant } = await this.agents.authorize(app, 'GET', 'streaming', { convId, agentProof });
						const peer = await this.agents.streamPeer(app, convId!);
						const bound = app;
						this.#wss.handleUpgrade(request, socket, head, ws => {
							ws.on('error', () => {
								ws.terminate();
							});
							void listenAgent(ws, globalEv, this.agents, bound, convId!, peer, Math.min(grant.expiresAt.getTime(), grant.tokenExpiresAt!.getTime()));
						});
						return;
					} catch { throw new AuthenticationError('Heartlink authorization denied'); }
				}
				if (app !== null && !app.permission.some(p => p === 'read:account')) {
					throw new AuthenticationError('Your app does not have necessary permissions to use websocket API.');
				}
			} catch (e) {
				if (e instanceof AuthenticationError) {
					if (token?.startsWith('cs_') && protocol === (clientApi ? 'desktop-v1' : 'web-v1')) {
						this.#wss.handleUpgrade(request, socket, head, ws => {
							ws.on('error', () => {
								ws.terminate();
							});
							ws.send(SESSION_REVOKED_FRAME, TEXT_FRAME_OPTIONS);
							ws.close(4001, 'Client session revoked');
						});
						return;
					}
					socket.write([
						'HTTP/1.1 401 Unauthorized',
						'WWW-Authenticate: Bearer realm="Misskey", error="invalid_token", error_description="Failed to authenticate"',
					].join('\r\n') + '\r\n\r\n');
				} else {
					socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
				}
				socket.destroy();
				return;
			}

			if (user?.isSuspended) {
				socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
				socket.destroy();
				return;
			}

			const contextId = ContextIdFactory.create();
			this.moduleRef.registerRequestByContextId<ConnectionRequest>({
				user,
				token: app,
			}, contextId);
			const stream = await this.moduleRef.create(MainStreamConnection, contextId);

			await stream.init();

			if (socket.destroyed) {
				stream.dispose();
				return;
			}

			this.#wss.handleUpgrade(request, socket, head, (ws) => {
				this.#wss.emit('connection', ws, request, {
					stream, user, app, sessionId,
				});
			});
		});

		this.#onRedisRawMessage = (_: string, data: string) => {
			let parsed: { channel?: string; message?: any };
			try {
				parsed = JSON.parse(data);
			} catch {
				return;
			}

			if (parsed.channel === 'internal' && parsed.message?.type === 'clientSessionRevoked') {
				const userId = parsed.message.body?.userId as string | undefined;
				const revokedSessionId = parsed.message.body?.sessionId as string | undefined;
				if (userId) {
					const listeners = this.#revocationListeners.get(userId);
					if (listeners) {
						for (const notify of [...listeners]) {
							notify(revokedSessionId);
						}
					}
				}
			}

			if (parsed.channel === 'broadcast') {
				if (parsed.message && broadcastStreams.size > 0) {
					const { type, body } = parsed.message;
					const frame = Buffer.from(JSON.stringify({ type, body }));
					for (const stream of broadcastStreams) stream.sendBroadcast(frame);
				}
			} else if (parsed.channel != null) {
				channelHub.emit(parsed.channel, parsed.message);
			}
			if (globalEv.listenerCount('message') > 0) {
				globalEv.emit('message', parsed);
			}
		};
		this.redisForSub.on('message', this.#onRedisRawMessage);

		this.#wss.on('connection', async (connection: WebSocket.WebSocket, request: http.IncomingMessage, ctx: {
			stream: MainStreamConnection,
			user: MiLocalUser | null;
			app: MiAccessToken | null;
			sessionId?: string;
		}) => {
			const { stream, user } = ctx;

			const ev = new ScopedChannelEmitter(channelHub);
			let counted = false;
			const revoked = () => {
				if (connection.readyState !== WebSocket.WebSocket.OPEN) return;
				connection.send(SESSION_REVOKED_FRAME, TEXT_FRAME_OPTIONS);
				connection.close(4001, 'Client session revoked');
			};

			const onRevoked = (revokedSessionId?: string) => {
				if (ctx.sessionId && (!revokedSessionId || revokedSessionId === ctx.sessionId)) {
					revoked();
				}
			};

			if (user && ctx.sessionId) {
				let set = this.#revocationListeners.get(user.id);
				if (!set) {
					set = new Set();
					this.#revocationListeners.set(user.id, set);
				}
				set.add(onRevoked);
			}

			connection.on('error', () => {
				connection.terminate();
			});

			connection.once('close', () => {
				broadcastStreams.delete(stream);
				ev.removeAllListeners();
				stream.dispose();
				if (user && ctx.sessionId) {
					const set = this.#revocationListeners.get(user.id);
					if (set) {
						set.delete(onRevoked);
						if (set.size === 0) this.#revocationListeners.delete(user.id);
					}
				}
				this.#connections.delete(connection);
				if (user && counted) this.onUserDisconnected(user);
			});

			try {
				await stream.listen(ev, connection);
				if (connection.readyState === WebSocket.WebSocket.OPEN) broadcastStreams.add(stream);
				// A revocation can happen after authentication while stream.init
				// runs. Subscribe first, then recheck to cover that setup interval.
				if (user && ctx.sessionId && !await this.clientSessionService.isActive(user.id, ctx.sessionId)) {
					revoked();
					return;
				}
			} catch {
				connection.close(1011, 'Failed to initialize stream');
				return;
			}
			if (connection.readyState !== WebSocket.WebSocket.OPEN) return;
			this.#connections.set(connection, Date.now());
			if (user) {
				counted = true;
				this.onUserConnected(user);
			}

			const touchConnection = () => {
				if (this.#connections.has(connection)) {
					this.#connections.set(connection, Date.now());
				}
			};
			connection.on('pong', touchConnection);
			connection.on('message', touchConnection);
		});

		// 一定期間通信が無いコネクションは実際には切断されている可能性があるため定期的にterminateする
		// Cloudflare/EdgeOne等のアイドルタイムアウト(60〜100秒)を下回る30秒間隔でpingし接続安定性を高める
		this.#cleanConnectionsIntervalId = setInterval(() => {
			const now = Date.now();
			for (const [connection, lastActive] of this.#connections.entries()) {
				if (now - lastActive > HEARTBEAT_TIMEOUT_MS) {
					connection.terminate();
					this.#connections.delete(connection);
				} else if (connection.readyState === WebSocket.WebSocket.OPEN) {
					connection.ping();
				}
			}
		}, HEARTBEAT_INTERVAL_MS);
		this.#cleanConnectionsIntervalId.unref?.();
	}

	@bindThis
	private onUserConnected(user: MiLocalUser): void {
		const activeUser = this.#activeUsers.get(user.id);
		if (activeUser) {
			activeUser.connections++;
			return;
		}

		this.usersService.updateLastActiveDate(user);
		const intervalId = setInterval(() => {
			this.usersService.updateLastActiveDate(user);
		}, 1000 * 60 * 5);
		intervalId.unref?.();
		this.#activeUsers.set(user.id, {
			connections: 1,
			intervalId,
		});
	}

	@bindThis
	private onUserDisconnected(user: MiLocalUser): void {
		const activeUser = this.#activeUsers.get(user.id);
		if (!activeUser) return;

		activeUser.connections--;
		if (activeUser.connections <= 0) {
			clearInterval(activeUser.intervalId);
			this.#activeUsers.delete(user.id);
		}
	}

	@bindThis
	public detach(): Promise<void> {
		if (this.#onRedisRawMessage) {
			this.redisForSub.off('message', this.#onRedisRawMessage);
			this.#onRedisRawMessage = null;
		}
		if (this.#cleanConnectionsIntervalId) {
			clearInterval(this.#cleanConnectionsIntervalId);
			this.#cleanConnectionsIntervalId = null;
		}
		for (const active of this.#activeUsers.values()) {
			clearInterval(active.intervalId);
		}
		this.#activeUsers.clear();
		this.#revocationListeners.clear();
		for (const connection of this.#connections.keys()) {
			connection.terminate();
		}
		this.#connections.clear();
		if (!this.#wss) return Promise.resolve();
		return new Promise((resolve) => {
			this.#wss.close(() => resolve());
		});
	}
}

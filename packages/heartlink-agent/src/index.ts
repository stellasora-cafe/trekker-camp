/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	computeDmConvId, computeRoomConvId, computeWireHash, domainEncode, encryptMessageWire, fromBase64Url,
	hmacSha384, randomBytes, toBase64Url,
} from '@trekker-camp/heartlink-crypto';
import type { MessageHeader, MessageWire } from '@trekker-camp/heartlink-crypto';
import { assertAgent, HeartlinkAgentError, verified } from './errors.js';
import { AgentMessages, unpack } from './messages.js';
import type { AgentMessage, AgentSendReceipt, TimelineEntry, WireProjection } from './messages.js';
import { AgentApi, pack } from './transport.js';
import type { AgentApiClientTransport, AgentCredentials, AgentDelegation, AgentTransport } from './transport.js';
import type { AgentDevice, AgentKeyStore, InitialDmEpoch } from './keystore.js';

export { HeartlinkAgentError } from './errors.js';
export type { HeartlinkAgentErrorCode } from './errors.js';
export { MemoryAgentKeyStore } from './keystore.js';
export type { AgentDevice, AgentKemKey, AgentKemRecipient, AgentKeyMaterial, AgentKeyStore, AgentKeyStorage, AgentSigner, InitialDmEpoch } from './keystore.js';
export type { AgentMessage, AgentSendReceipt } from './messages.js';
export type { AgentApiClientTransport, AgentCredentials, AgentDelegation, AgentScope, AgentTransport } from './transport.js';
export { createHeartlinkMcpTools } from './mcp.js';
export type { AgentMcpTool, AgentMcpToolResult, UntrustedAgentMessage } from './mcp.js';

export interface AgentOpenOptions {
	origin: string;
	userId: string;
	transport?: AgentTransport | AgentApiClientTransport | typeof fetch;
	keyStore: AgentKeyStore;
	delegation?: AgentDelegation | null;
	/** Model A native account or web session credential, if the transport does not supply it. */
	credential?: string;
}

export interface AgentHistoryOptions { limit?: number; cursor?: string }
export interface AgentHistoryPage { messages: AgentMessage[]; cursor: string | null }
export interface AgentSendOptions { text: string; clientMsgId?: string }
export interface AgentConversation {
	history(options?: AgentHistoryOptions): Promise<AgentHistoryPage>;
	send(options: AgentSendOptions): Promise<AgentSendReceipt>;
}

export interface AgentSyncOptions {
	after?: string | null;
	/** Limit a delegated sync to this DM. */
	peerId?: string;
}

export type AgentSyncItem = { type: 'message'; message: AgentMessage } |
	{ type: 'control' | 'tombstone'; convId: string; convSeq: string; messageId?: string; kind?: string };

export interface AgentSyncPage { items: AgentSyncItem[]; cursor: string; hasMore: boolean }

type Target = { kind: 'dm' | 'room'; id: string; convId: string };
type SyncPosition = [convId: string, serverCursor: string, through: string];
type Cursor = ['history', convId: string, beforeId: string, through: string] | ['sync', SyncPosition[]];
type ServerSyncItem = Partial<WireProjection> & {
	type: 'message' | 'control' | 'tombstone';
	messageId?: string | null;
	kind?: string | null;
	convSeq: string;
};

interface PendingSend {
	wire: string;
	epochHash: string;
	clientMsgId: string;
	counter: string;
	binding: string;
	initialCommit?: InitialDmEpoch['initialCommit'];
}

interface SendState {
	pending?: PendingSend;
	head?: { epochHash: string; counter: string; wireHash: string };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const convFormat = /^[A-Za-z0-9_-]{64}$/;
const subjectFormat = /^[a-zA-Z0-9]{1,128}$/;
const idFormat = /^[A-Za-z0-9_-]{1,128}$/;
const sequenceFormat = /^(?:0|[1-9][0-9]{0,19})$/;

function readCursor(value: string): Cursor {
	try {
		const cursor = unpack<Cursor>(value);
		if (cursor[0] === 'history' && cursor.length === 4 && typeof cursor[1] === 'string' && convFormat.test(cursor[1]) &&
			typeof cursor[2] === 'string' && subjectFormat.test(cursor[2]) && typeof cursor[3] === 'string' && sequenceFormat.test(cursor[3])) return cursor;
		if (cursor[0] === 'sync' && cursor.length === 2 && Array.isArray(cursor[1]) &&
			cursor[1].every(row => Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' &&
				(row[0] === '' || convFormat.test(row[0])) && typeof row[1] === 'string' && row[1].length <= 4096 &&
				typeof row[2] === 'string' && sequenceFormat.test(row[2]))) return cursor;
	} catch {
		// Treat malformed pagination tokens as invalid input without exposing their contents.
	}
	throw new HeartlinkAgentError('INVALID_HEARTLINK_REQUEST');
}

export class Heartlink {
	#origin: string;
	#userId: string;
	#device: AgentDevice;
	#delegation?: AgentDelegation;
	#credentialsKey: string;
	#keyStore: AgentKeyStore;
	#api: AgentApi;
	#messages: AgentMessages;
	#knownDms = new Set<string>();
	#sendQueue = new Map<string, Promise<AgentSendReceipt>>();

	private constructor(options: AgentOpenOptions, device: AgentDevice, credentialsKey: string, credentials?: AgentCredentials) {
		this.#origin = options.origin;
		this.#userId = options.userId;
		this.#device = device;
		this.#keyStore = options.keyStore;
		this.#delegation = options.delegation ?? undefined;
		this.#credentialsKey = credentialsKey;
		this.#api = new AgentApi({
			...options, delegation: this.#delegation, device, credentials,
			saveCredentials: value => this.#write(this.#credentialsKey, value),
		});
		this.#messages = new AgentMessages(this.#origin, this.#userId, this.#delegation, this.#api, this.#keyStore);
		for (const peer of this.#delegation?.knownPeerIds ?? []) {
			const convId = this.#dmId(peer);
			if (this.#allows(convId)) this.#knownDms.add(convId);
		}
		if (this.#delegation?.scopeKind === 'single_conversation') this.#knownDms.add(this.#delegation.scopeValues[0]);
	}

	static async open(options: AgentOpenOptions): Promise<Heartlink> {
		let origin: URL;
		try {
			origin = new URL(options.origin);
		} catch {
			throw new HeartlinkAgentError('INVALID_HEARTLINK_REQUEST');
		}
		assertAgent(origin.protocol === 'https:' && origin.pathname === '/' && !origin.search && !origin.hash &&
			!origin.username && !origin.password && typeof options.userId === 'string' && subjectFormat.test(options.userId));
		const supplied = options.delegation;
		let delegation: AgentDelegation | undefined;
		if (supplied) {
			assertAgent((supplied.mode === 'read_only' || supplied.mode === 'read_write') &&
				idFormat.test(supplied.delegationId) && idFormat.test(supplied.agentDeviceId) && idFormat.test(supplied.tokenBindingId) &&
				typeof supplied.accessToken === 'string' && !!supplied.accessToken && typeof supplied.refreshHandle === 'string' &&
				!!supplied.refreshHandle && Number.isSafeInteger(supplied.expiresAt));
			switch (supplied.scopeKind) {
				case 'all_dms':
					assertAgent(!supplied.scopeValues?.length);
					delegation = { ...supplied, scopeValues: [] };
					break;
				case 'allowlist_peers':
					assertAgent(supplied.scopeValues.every(peer => typeof peer === 'string' && subjectFormat.test(peer) && peer !== options.userId));
					delegation = { ...supplied, scopeValues: [...supplied.scopeValues] };
					break;
				case 'single_conversation':
					assertAgent(supplied.scopeValues.length === 1 && convFormat.test(supplied.scopeValues[0]));
					delegation = { ...supplied, scopeValues: [supplied.scopeValues[0]] };
					break;
				default:
					throw new HeartlinkAgentError('INVALID_HEARTLINK_REQUEST');
			}
		}
		let device: AgentDevice;
		let stored: AgentCredentials | undefined;
		const credentialsKey = pack(['credentials', origin.origin, options.userId, delegation?.tokenBindingId ?? null]);
		try {
			device = await options.keyStore.getDevice();
			if (delegation) {
				const bytes = await options.keyStore.read(credentialsKey);
				if (bytes) stored = JSON.parse(decoder.decode(bytes)) as AgentCredentials;
			}
		} catch {
			throw new HeartlinkAgentError('KEYSTORE_ERROR');
		}
		assertAgent(device && idFormat.test(device.id), 'KEY_UNAVAILABLE');
		assertAgent(!delegation || device.id === delegation.agentDeviceId, 'SCOPE_DENIED');
		const credentials = delegation && (stored ?? {
			accessToken: delegation.accessToken, refreshHandle: delegation.refreshHandle, expiresAt: delegation.expiresAt, serial: delegation.serial,
		});
		return new Heartlink({ ...options, origin: origin.origin, delegation }, device, credentialsKey, credentials);
	}

	async #read<T>(key: string): Promise<T | undefined> {
		try {
			const value = await this.#keyStore.read(key);
			return value && JSON.parse(decoder.decode(value)) as T;
		} catch {
			throw new HeartlinkAgentError('KEYSTORE_ERROR');
		}
	}

	async #write(key: string, value: object): Promise<void> {
		try {
			await this.#keyStore.write(key, encoder.encode(JSON.stringify(value)));
		} catch {
			throw new HeartlinkAgentError('KEYSTORE_ERROR');
		}
	}

	get mode(): 'read_only' | 'read_write' {
		return this.#delegation?.mode ?? 'read_write';
	}

	#dmId(peerId: string) {
		assertAgent(typeof peerId === 'string' && subjectFormat.test(peerId) && peerId !== this.#userId);
		return toBase64Url(computeDmConvId(this.#origin, this.#userId, peerId));
	}

	#allows(convId: string) {
		const grant = this.#delegation;
		if (!grant || grant.scopeKind === 'all_dms') return true;
		if (grant.scopeKind === 'single_conversation') return grant.scopeValues[0] === convId;
		return grant.scopeValues.some(peer => this.#dmId(peer) === convId);
	}

	dm(peerId: string): AgentConversation {
		return this.#conversation({ kind: 'dm', id: peerId, convId: this.#dmId(peerId) });
	}

	room(roomId: string): AgentConversation {
		assertAgent(!this.#delegation, 'SCOPE_DENIED');
		assertAgent(typeof roomId === 'string' && subjectFormat.test(roomId));
		return this.#conversation({ kind: 'room', id: roomId, convId: toBase64Url(computeRoomConvId(this.#origin, roomId)) });
	}

	#conversation(target: Target): AgentConversation {
		return {
			history: options => this.#history(target, options),
			send: options => this.#queueSend(target, options),
		};
	}

	async #history(target: Target, options: AgentHistoryOptions = {}): Promise<AgentHistoryPage> {
		assertAgent(this.#allows(target.convId), 'SCOPE_DENIED');
		const limit = options.limit ?? 30;
		assertAgent(Number.isInteger(limit) && limit >= 1 && limit <= 100);
		const cursor = options.cursor === undefined ? undefined : readCursor(options.cursor);
		assertAgent(!cursor || cursor[0] === 'history' && cursor[1] === target.convId);
		const fields = target.kind === 'dm' ? { userId: target.id } : { roomId: target.id };
		const page = await this.#api.request<TimelineEntry[]>(
			target.kind === 'dm' ? 'chat/messages/user-timeline' : 'chat/messages/room-timeline',
			{ ...fields, limit, ...(cursor ? { untilId: cursor[2] } : {}) });
		assertAgent(Array.isArray(page), 'TAMPERED_REJECTED');
		const messages: AgentMessage[] = [];
		for (const entry of page) {
			assertAgent(typeof entry?.id === 'string' && subjectFormat.test(entry.id), 'TAMPERED_REJECTED');
			if (entry.encryptionVersion !== 1 || entry.itemType === 'tombstone' || entry.itemType === 'control') continue;
			messages.push(await this.#messages.decrypt(entry.id, target.convId, entry, target.kind === 'dm' ? target.id : undefined));
		}
		if (target.kind === 'dm') this.#knownDms.add(target.convId);
		let through = BigInt(cursor?.[3] ?? '0');
		for (const message of messages) {
			const position = BigInt(message.convSeq);
			if (position > through) through = position;
		}
		return { messages, cursor: page.length ? pack(['history', target.convId, page.at(-1)!.id, String(through)]) : null };
	}

	async #queueSend(target: Target, options: AgentSendOptions): Promise<AgentSendReceipt> {
		assertAgent(this.mode === 'read_write' && this.#allows(target.convId), 'SCOPE_DENIED');
		assertAgent(typeof options?.text === 'string' && options.text.length > 0 && Array.from(options.text).length <= 2000 &&
			(options.clientMsgId === undefined || typeof options.clientMsgId === 'string' && options.clientMsgId.length > 0 && options.clientMsgId.length <= 128));
		const { text, clientMsgId } = options;
		const prior = this.#sendQueue.get(target.convId);
		const next = (async () => {
			await prior?.catch(() => undefined);
			return this.#send(target, text, clientMsgId);
		})();
		this.#sendQueue.set(target.convId, next);
		try {
			return await next;
		} finally {
			if (this.#sendQueue.get(target.convId) === next) this.#sendQueue.delete(target.convId);
		}
	}

	#sendKey(convId: string, clientMsgId: string | null = null) {
		return pack(['send', this.#origin, this.#userId, this.#device.id, this.#delegation?.delegationId ?? null, convId, clientMsgId]);
	}

	async #submit(target: Target, state: SendState, pending: PendingSend): Promise<AgentSendReceipt> {
		const receiptKey = this.#sendKey(target.convId, pending.clientMsgId);
		const saved = await this.#read<{ binding: string; receipt: AgentSendReceipt }>(receiptKey);
		let receipt = saved?.receipt;
		if (!receipt) {
			const response = await this.#api.request<TimelineEntry>(
				target.kind === 'dm' ? 'chat/messages/create-to-user' : 'chat/messages/create-to-room', {
					...(target.kind === 'dm' ? { toUserId: target.id } : { toRoomId: target.id }),
					encryptionVersion: 1, wire: pending.wire, expectedEpochHash: pending.epochHash,
					...(pending.initialCommit ? { initialCommit: pending.initialCommit } : {}),
				});
			receipt = await this.#messages.acknowledge(response, target.convId, pending.wire, pending.clientMsgId);
			await this.#write(receiptKey, { binding: pending.binding, receipt });
		}
		state.head = { epochHash: pending.epochHash, counter: pending.counter, wireHash: toBase64Url(computeWireHash(unpack<MessageWire>(pending.wire))) };
		delete state.pending;
		await this.#write(this.#sendKey(target.convId), state);
		if (target.kind === 'dm') this.#knownDms.add(target.convId);
		return receipt;
	}

	async #prepareSend(target: Target, text: string, clientMsgId: string, binding: string, state: SendState): Promise<PendingSend> {
		let prepared: Awaited<ReturnType<AgentMessages['preparedDm']>>;
		const epoch = await this.#messages.head(target.convId).catch(async (error: unknown) => {
			if (target.kind === 'dm' && error instanceof HeartlinkAgentError &&
				(error.code === 'HEARTLINK_ACCESS_DENIED' || error.code === 'SCOPE_DENIED')) {
				prepared = await this.#messages.preparedDm(target.id, target.convId);
				if (prepared) return prepared;
			}
			throw error;
		});
		const head = state.head?.epochHash === epoch.hash ? state.head : undefined;
		const counter = head ? BigInt(head.counter) + 1n : 0n;
		const header: MessageHeader = [
			1, 1, fromBase64Url(target.convId), epoch.epoch, fromBase64Url(epoch.hash), 'message', null,
			this.#userId, this.#device.id, this.#delegation?.delegationId ?? null, fromBase64Url(clientMsgId),
			counter, head ? fromBase64Url(head.wireHash) : null, null,
		];
		const wire = await verified(async () => pack(await encryptMessageWire(this.#origin, epoch.key, header, [[text, null], [], null], [], this.#device.signingSecret)));
		return { wire, epochHash: epoch.hash, clientMsgId, counter: String(counter), binding, initialCommit: prepared?.initialCommit };
	}

	async #send(target: Target, text: string, requestedId?: string): Promise<AgentSendReceipt> {
		let id: Uint8Array = randomBytes(16);
		if (requestedId) {
			const canonical = /^[A-Za-z0-9_-]{21}[AQgw]$/.test(requestedId);
			id = canonical ? fromBase64Url(requestedId) :
				hmacSha384(this.#device.signingSecret[0], domainEncode(this.#origin, 'agent-client-id', [target.convId, requestedId])).slice(0, 16);
		}
		const clientMsgId = toBase64Url(id);
		const binding = toBase64Url(hmacSha384(this.#device.signingSecret[0],
			domainEncode(this.#origin, 'agent-send-binding', [target.convId, id, text])));
		const key = this.#sendKey(target.convId);
		const state = await this.#read<SendState>(key) ?? {};
		const saved = await this.#read<{ binding: string; receipt: AgentSendReceipt }>(this.#sendKey(target.convId, clientMsgId));
		if (saved) assertAgent(saved.binding === binding, 'HEARTLINK_CONFLICT');
		for (let attempt = 0; attempt < 2; attempt++) {
			if (state.pending?.clientMsgId === clientMsgId) assertAgent(state.pending.binding === binding, 'HEARTLINK_CONFLICT');
			if (!state.pending) {
				if (saved) return saved.receipt;
				state.pending = await this.#prepareSend(target, text, clientMsgId, binding, state);
				await this.#write(key, state);
			}
			const pending = state.pending;
			try {
				const receipt = await this.#submit(target, state, pending);
				if (pending.clientMsgId === clientMsgId) return receipt;
			} catch (error) {
				if (!(error instanceof HeartlinkAgentError) || (error.code !== 'STALE_EPOCH' && error.code !== 'REKEY_REQUIRED')) throw error;
				delete state.pending;
				await this.#write(key, state);
				if (error.code === 'REKEY_REQUIRED' || attempt === 1) throw error;
			}
		}
		throw new HeartlinkAgentError('HEARTLINK_CONFLICT');
	}

	async refreshToken(): Promise<{ expiresAt: number; serial?: number }> {
		const { expiresAt, serial } = await this.#api.refresh();
		return { expiresAt, serial };
	}

	async sync(options: AgentSyncOptions = {}): Promise<AgentSyncPage> {
		const after = options.after == null ? undefined : readCursor(options.after);
		const previous = new Map(after?.[0] === 'sync' ? after[1].map(row => [row[0], row]) :
			after?.[0] === 'history' ? [[after[1], [after[1], '', after[3]] satisfies SyncPosition]] : []);
		const selected = options.peerId === undefined ? undefined : this.#dmId(options.peerId);
		const convIds = selected ? [selected] : after?.[0] === 'history' ? [after[1]] :
			this.#delegation ? [...new Set([...this.#knownDms, ...previous.keys()])].sort() : previous.size ? [...previous.keys()] : [''];
		const items: AgentSyncItem[] = [];
		const next: SyncPosition[] = [];
		let hasMore = false;
		for (const id of convIds) {
			assertAgent((id || !this.#delegation) && this.#allows(id), 'SCOPE_DENIED');
			const [, cursor, through] = previous.get(id) ?? [id, '', '0'];
			const page = await this.#api.request<{ items: ServerSyncItem[]; cursor: string; hasMore: boolean }>('heartlink/sync', {
				...(id ? { convId: id } : {}), ...(cursor ? { cursor } : {}), limit: 50,
			});
			assertAgent(Array.isArray(page?.items) && typeof page.cursor === 'string' && typeof page.hasMore === 'boolean', 'TAMPERED_REJECTED');
			for (const item of page.items) {
				assertAgent(item && typeof item.convId === 'string' && convFormat.test(item.convId) &&
					(!id || item.convId === id) && typeof item.convSeq === 'string' && sequenceFormat.test(item.convSeq), 'TAMPERED_REJECTED');
				if (BigInt(item.convSeq) <= BigInt(through)) continue;
				if (item.type === 'message') {
					assertAgent(typeof item.messageId === 'string' && typeof item.wire === 'string' &&
						typeof item.stampBody === 'string' && typeof item.serverStamp === 'string', 'TAMPERED_REJECTED');
					items.push({ type: 'message', message: await this.#messages.decrypt(item.messageId, item.convId, item as WireProjection) });
				} else {
					assertAgent(item.type === 'control' || item.type === 'tombstone', 'TAMPERED_REJECTED');
					items.push({ type: item.type, convId: item.convId, convSeq: item.convSeq, messageId: item.messageId ?? undefined, kind: item.kind ?? undefined });
				}
			}
			next.push([id, page.cursor, through]);
			hasMore ||= page.hasMore;
		}
		return { items, cursor: pack(['sync', next]), hasMore };
	}
}

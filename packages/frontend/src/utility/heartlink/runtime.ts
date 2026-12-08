/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { clearLegacyDraft, inspectLegacyDrafts, retryPendingWipe, wipeAccountDatabase } from './idb-store.js';
import { accountApi, errorCode } from './transport.js';
import { HeartlinkWorkerClient } from './worker-client.js';
import type { HybridPair } from '@trekker-camp/heartlink-crypto';
import type { DevicePinInput, OnboardingInput } from './account-keys.js';
import type { ChatTarget, ChatInput, RawMessage, RoomCreateInput, RoomUpdate } from './chat.js';
import type { AbuseInput, AppealInput } from './cases.js';
import type { MessageTarget, SendInput, StampedMessage } from './conversations.js';
import type { StorageMode } from './idb-store.js';
import type { Args, DelegationInput, Method, Result, RuntimePins } from './operations.js';
import type { ApiTransport, HeartlinkErrorCode } from './transport.js';
import type { RpcOptions } from './worker-client.js';

export type { DevicePinInput, OnboardingInput, ChatInput, ChatTarget, RawMessage, RoomCreateInput, RoomUpdate, AbuseInput, AppealInput, DelegationInput, RuntimePins };

export interface RuntimeState {
	readonly userId: string | null;
	readonly status: 'locked' | 'opening' | 'setup' | 'unlocked';
	readonly storageMode: StorageMode | null;
	readonly hasPendingOnboarding: boolean;
	readonly error: HeartlinkErrorCode | null;
}

export interface InitialCommit {
	expectedParent: string;
	expectedAccessRev: number;
	commit: string;
	envelopes: { recipientId: string; envelope: string }[];
	opId: string;
}

export class HeartlinkRuntime extends EventTarget {
	private snapshot: RuntimeState = { userId: null, status: 'locked', storageMode: null, hasPendingOnboarding: false, error: null };
	private client: HeartlinkWorkerClient | undefined;
	private channel?: BroadcastChannel;
	private urls = new Map<string, Set<string>>();
	private session = new AbortController();
	private origin = '';
	private opening?: Promise<void>;
	private erasing = new Set<string>();

	constructor(private readonly transport?: ApiTransport, private readonly pins: RuntimePins = {}) {
		super();
	}

	private api: ApiTransport = <T>(endpoint: string, data: Record<string, unknown>, signal?: AbortSignal) => {
		const userId = this.state.userId;
		if (!userId) throw new Error('ACCOUNT_LOCKED');
		return this.transport ? this.transport<T>(endpoint, data, signal) : accountApi<T>(userId, endpoint, data, signal);
	};

	get state() {
		return this.snapshot;
	}

	private update(change: Partial<RuntimeState>) {
		this.snapshot = Object.freeze({ ...this.snapshot, ...change });
		this.dispatchEvent(new Event('change'));
	}

	private listen() {
		if (!this.channel && typeof BroadcastChannel !== 'undefined') {
			this.channel = new BroadcastChannel('heartlink-session');
			this.channel.onmessage = ({ data }) => {
				if (data?.type === 'lock' && data.userId === this.state.userId) this.lock();
			};
		}
	}

	unlock(userId: string, origin = window.location.origin) {
		if (this.erasing.has(userId)) return Promise.reject(new Error('ACCOUNT_LOCKED'));
		if (this.state.userId === userId && this.origin === origin && this.client) return this.opening ?? Promise.resolve();
		this.lock();
		this.origin = origin;
		this.listen();
		this.session = new AbortController();
		const client = new HeartlinkWorkerClient(this.api);
		this.client = client;
		this.update({ userId, status: 'opening' });
		this.opening = retryPendingWipe(origin, userId).then(() => client.open(origin, userId, this.pins)).then(ready => {
			if (this.client !== client) throw new Error('ACCOUNT_LOCKED');
			this.update({ storageMode: ready.storageMode, status: ready.hasIdentity ? 'unlocked' : 'setup', hasPendingOnboarding: Boolean(ready.hasPendingOnboarding) });
			if (ready.hasIdentity) void this.call('resumeAgents', [], { priority: 'background' }).catch(() => {});
		}).catch(error => {
			if (this.client === client) {
				this.lock();
				this.update({ error: errorCode(error, 'WORKER_FAILED') });
			}
			throw error;
		});
		return this.opening;
	}

	async call<K extends Method>(method: K, args: Args<K>, options: RpcOptions = {}): Promise<Result<K>> {
		const client = this.client;
		if (!client || this.state.status === 'opening') throw new Error('ACCOUNT_LOCKED');
		try {
			const value = await client.call(method, args, options);
			if (this.client !== client) throw new Error('ACCOUNT_LOCKED');
			if (method === 'completeOnboardingWithPin' || method === 'recoverDeviceWithPin') this.update({ status: 'unlocked', hasPendingOnboarding: false, error: null });
			return value;
		} catch (error) {
			const rawMsg = error instanceof Error ? error.message : '';
			const code = errorCode(error, 'VERIFICATION_FAILED');
			if (this.client === client && code !== 'ABORTED') this.update({ error: code });
			if (code === 'PIN_WRONG' && rawMsg.startsWith('PIN_WRONG:')) throw new Error(rawMsg);
			throw new Error(code);
		}
	}

	async sendMessage(target: MessageTarget, input: SendInput, options: RpcOptions & { initialCommit?: InitialCommit; requestId?: string; siteKey?: HybridPair } = {}) {
		const requestId = options.requestId ?? crypto.randomUUID();
		const session = this.session;
		await this.call('prepareSend', [requestId, target, input, options.initialCommit], options);
		try {
			if (session !== this.session || session.signal.aborted) throw new Error('ACCOUNT_LOCKED');
			return await this.call('retrySend', [requestId, options.siteKey], { signal: options.signal, priority: options.priority });
		} catch (error) {
			throw Object.assign(new Error(errorCode(error, 'NETWORK_ERROR')), { requestId });
		}
	}

	decryptMessage(message: StampedMessage, device: HybridPair, site: HybridPair, signal?: AbortSignal) {
		return this.call('decryptMessage', [message, device, site], { priority: 'visible', signal });
	}

	completeOnboardingWithPin(input: OnboardingInput) {
		if (this.state.status === 'unlocked') {
			if (!input.reset) return Promise.reject(new Error('HEARTLINK_CONFLICT'));
			this.update({ status: 'setup' });
		}
		return this.call('completeOnboardingWithPin', [{ ...input }]);
	}

	recoverDeviceWithPin(input: DevicePinInput) {
		return this.call('recoverDeviceWithPin', [{ ...input }]);
	}

	rotatePinWithCurrentDevice(input: DevicePinInput) {
		return this.call('rotatePinWithCurrentDevice', [{ ...input }]);
	}

	prepareOAuthDelegationPayload(args: DelegationInput) {
		const { grant, delegCert, agentProof, envelopes } = args;
		return this.call('prepareOAuthDelegationPayload', [{
			grant: { ...grant, signingPk: [grant.signingPk[0], grant.signingPk[1]], scopeValues: [...grant.scopeValues], peerSalts: { ...grant.peerSalts } },
			delegCert, agentProof, envelopes: envelopes.map(e => ({ ...e })),
		}]);
	}

	sendEncryptedMessage(target: ChatTarget, input: ChatInput) {
		return this.call('sendEncryptedMessage', [{ userId: target.userId, roomId: target.roomId }, { text: input.text, localFile: input.localFile, driveFileId: input.driveFileId }]);
	}

	sendEncryptedReaction(target: ChatTarget, messageId: string, kind: 'react' | 'unreact', emoji: string) {
		return this.call('sendEncryptedReaction', [{ userId: target.userId, roomId: target.roomId }, messageId, kind, emoji]);
	}

	sendEncryptedDelete(target: ChatTarget, messageId: string) {
		return this.call('sendEncryptedDelete', [{ userId: target.userId, roomId: target.roomId }, messageId]);
	}

	decryptChatMessage(rawMessage: RawMessage) {
		const { id, encryptionVersion, wire, stampBody, serverStamp, convId, convSeq, fromUserId, toUserId, toRoomId } = rawMessage;
		return this.call('decryptChatMessage', [{ id, encryptionVersion, wire, stampBody, serverStamp, convId, convSeq, fromUserId, toUserId, toRoomId }]);
	}

	createEncryptedRoom(input: RoomCreateInput) {
		return this.call('createEncryptedRoom', [{ ...input }]);
	}

	decryptRoomInfo(roomId: string) {
		return this.call('decryptRoomInfo', [roomId]);
	}

	buildAndSubmitRoomUpdate(roomId: string, input: RoomUpdate) {
		return this.call('buildAndSubmitRoomUpdate', [roomId, { ...input }]);
	}

	inviteToEncryptedRoom(roomId: string, inviteeId: string) {
		return this.call('inviteToEncryptedRoom', [roomId, inviteeId]);
	}

	joinEncryptedRoom(roomId: string, inviteId?: string) {
		return this.call('joinEncryptedRoom', inviteId ? [roomId, inviteId] : [roomId]);
	}

	leaveEncryptedRoom(roomId: string) {
		return this.call('leaveEncryptedRoom', [roomId]);
	}

	getVerifiedContactInfo(peerId: string) {
		return this.call('getVerifiedContactInfo', [peerId]);
	}

	verifyAndPersistContactQr(peerId: string, qrBytes: Uint8Array) {
		return this.call('verifyAndPersistContactQr', [peerId, qrBytes]);
	}

	submitEncryptedAbuseReport(input: AbuseInput) {
		return this.call('submitEncryptedAbuseReport', [{ ...input, contextMessageIds: input.contextMessageIds && [...input.contextMessageIds] }]);
	}

	authenticateAppealSession(userId: string) {
		return this.call('authenticateAppealSession', [userId]);
	}

	listAppeals(ticket?: string) {
		return this.call('listAppeals', [ticket]);
	}

	loadAppealCase(appealId: string, ticket?: string) {
		return this.call('loadAppealCase', [appealId, ticket]);
	}

	submitSignedAppeal(args: AppealInput) {
		return this.call('submitSignedAppeal', [{ ...args, selectedMessageIds: [...args.selectedMessageIds] }]);
	}

	inspectLegacyDrafts() {
		return inspectLegacyDrafts();
	}

	async claimLegacyDraft(legacyId: string, conversationId: string) {
		const drafts = inspectLegacyDrafts();
		if (!Object.hasOwn(drafts, legacyId)) return;
		await this.call('saveDraft', [conversationId, drafts[legacyId]]);
		if (JSON.stringify(inspectLegacyDrafts()[legacyId]) === JSON.stringify(drafts[legacyId])) clearLegacyDraft(legacyId);
	}

	clearLegacyDraft(legacyId: string) {
		clearLegacyDraft(legacyId);
	}

	async attachmentUrl(convId: string, stream: Args<'downloadAttachment'>[1], signal?: AbortSignal) {
		const session = this.session;
		const urls = this.urls.get(convId) ?? new Set<string>();
		this.urls.set(convId, urls);
		const blob = await this.call('downloadAttachment', [convId, { capability: [...stream.capability], manifest: [...stream.manifest], fileHash: stream.fileHash }], { signal });
		if (session.signal.aborted || this.urls.get(convId) !== urls) throw new Error('ABORTED');
		const url = URL.createObjectURL(blob);
		urls.add(url);
		return url;
	}

	releaseConversation(convId: string) {
		for (const url of this.urls.get(convId) ?? []) URL.revokeObjectURL(url);
		this.urls.delete(convId);
	}

	lock() {
		this.session.abort();
		this.client?.terminate();
		this.client = undefined;
		this.opening = undefined;
		for (const convId of this.urls.keys()) this.releaseConversation(convId);
		this.channel?.close();
		this.channel = undefined;
		this.update({ userId: null, status: 'locked', storageMode: null, hasPendingOnboarding: false, error: null });
	}

	async lockAndWipeForSignout(userId: string, origin = window.location.origin) {
		const mode = this.state.userId === userId ? this.state.storageMode : null;
		this.erasing.add(userId);
		try {
			this.listen();
			this.channel?.postMessage({ type: 'lock', userId });
		} catch { /* Local credential clearing also works without cross-tab messaging. */ }
		if (this.state.userId === userId || !this.state.userId) this.lock();
		try {
			await wipeAccountDatabase(origin, userId, mode === 'indexeddb');
		} finally {
			this.erasing.delete(userId);
		}
	}
}

export const heartlinkRuntime = new HeartlinkRuntime();

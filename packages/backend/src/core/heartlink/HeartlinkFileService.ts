/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource, In, LessThanOrEqual, Raw } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { CHUNK_SIZE, fromBase64Url, hashStructure, toBase64Url, validateManifest } from '@trekker-camp/heartlink-crypto';
import type { BlobRefs, Manifest } from '@trekker-camp/heartlink-crypto';
import type { MiAccessToken } from '@/models/AccessToken.js';
import { HeartlinkKeyEnvelope } from '@/models/HeartlinkKeyEnvelope.js';
import { activeGrant, checkAgentScope, isAgent } from './agent-access.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { HeartlinkAbuseCase, HeartlinkAbuseAppeal, HeartlinkAbuseEvidence, HeartlinkBlob, HeartlinkCaseHold, HeartlinkConversation, MiAbuseUserReport, MiChatMessage, MiUser } from '@/models/_.js';
import { ChatService } from '@/core/ChatService.js';
import { RoleService } from '@/core/RoleService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { accessFloor } from './room-access.js';
import { binary, check, lockUsers, tuple, unpack } from './protocol.js';

// Canonical CBOR for a full sealed frame contains 73 bytes of framing, salt, commitment and GCM tag.
const fullFrameBytes = CHUNK_SIZE + 73;
const emptyFrameBytes = 69;

interface Upload { convId: string; blobId: string }

export async function bindFiles(tx: EntityManager, actor: string, convId: string, messageId: string, refs: BlobRefs) {
	const used = new Set<string>();
	for (const entry of refs) {
		const [raw, hash] = tuple(entry, 2);
		const blobId = toBase64Url(binary(raw, 16));
		check(!used.has(blobId));
		used.add(blobId);
		const blob = await tx.findOne(HeartlinkBlob, { where: { blobId }, lock: { mode: 'pessimistic_write' } });
		check(blob && blob.uploaderId === actor && blob.convId === convId && blob.uploadState === 'ready' &&
			blob.referenceExpiry.getTime() > Date.now() && blob.cipherManifestHash === toBase64Url(binary(hash, 48)), 'denied');
		await tx.update(HeartlinkBlob, blobId, { messageId, uploadState: 'bound' });
	}
}

@Injectable()
export class HeartlinkFileService {
	private root: string;

	constructor(@Inject(DI.db) private db: DataSource, @Inject(DI.config) private config: Config,
		private chat: ChatService, private roles: RoleService, private drive: DriveFileEntityService) {
		this.root = resolve(process.env.HEARTLINK_FILES_DIR ?? join(config.rootDir, 'heartlink-files'));
	}

	private async writeAccess(tx: EntityManager, actor: string, convId: string) {
		await lockUsers(tx, [actor]);
		const conv = await tx.findOne(HeartlinkConversation, { where: { convId }, lock: { mode: 'pessimistic_write' } });
		check(conv, 'denied');
		await accessFloor(tx, actor, conv, true);
		check(!conv.pendingRekey, 'rekey');
		if (!conv.roomId) await this.chat.checkDmPermission({ id: actor }, await tx.findOneByOrFail(MiUser, { id: conv.userA === actor ? conv.userB! : conv.userA! }));
	}

	public async begin(actor: string, input: Upload & { streamKind: string; expectedParts: number; expectedBytes: number }) {
		await this.chat.checkChatAvailability(actor, 'write');
		const { convId, blobId, expectedParts, expectedBytes, streamKind } = input;
		const bytes = fromBase64Url(blobId);
		check(bytes.length === 16 && toBase64Url(bytes) === blobId);
		check(['original', 'thumbnail'].includes(streamKind) && Number.isSafeInteger(expectedParts) && expectedParts > 0 && expectedParts <= 0xffffffff);
		check(Number.isSafeInteger(expectedBytes) && expectedBytes >= (expectedParts - 1) * fullFrameBytes + emptyFrameBytes && expectedBytes <= expectedParts * fullFrameBytes && expectedBytes <= this.config.maxFileSize);
		return this.db.transaction(async tx => {
			await this.writeAccess(tx, actor, convId);
			const previous = await tx.findOneBy(HeartlinkBlob, { blobId });
			if (previous) {
				check(previous.uploaderId === actor && previous.convId === convId && previous.streamKind === streamKind &&
					Number(previous.expectedParts) === expectedParts && Number(previous.cipherBytes) === expectedBytes && previous.referenceExpiry.getTime() > Date.now() &&
					previous.uploadState === 'staged', 'conflict');
				return { blobId };
			}
			const policy = await this.roles.getUserPolicies(actor);
			check(expectedBytes <= policy.maxFileSizeMb * 1024 * 1024, 'denied');
			check(expectedBytes + await this.drive.calcDriveUsageOf(actor) <= policy.driveCapacityMb * 1024 * 1024, 'denied');
			await tx.insert(HeartlinkBlob, { blobId, uploaderId: actor, convId, streamKind, expectedParts: String(expectedParts), cipherBytes: String(expectedBytes),
				cipherManifestHash: '', uploadState: 'staged', referenceExpiry: new Date(Date.now() + 86400000), objectPath: Buffer.from(bytes).toString('hex'), caseRefs: [] });
			return { blobId };
		});
	}

	private async staged(tx: EntityManager, actor: string, input: Upload) {
		await this.writeAccess(tx, actor, input.convId);
		const blob = await tx.findOne(HeartlinkBlob, { where: { blobId: input.blobId }, lock: { mode: 'pessimistic_write' } });
		check(blob && blob.uploaderId === actor && blob.convId === input.convId && !blob.messageId && blob.referenceExpiry.getTime() > Date.now(), 'denied');
		return blob;
	}

	public async putPart(actor: string, input: Upload & { index: number; ciphertext: string }) {
		await this.chat.checkChatAvailability(actor, 'write');
		const frame = Buffer.from(fromBase64Url(input.ciphertext));
		check(frame.length <= CHUNK_SIZE + 80 && frame.length > 0);
		await this.db.transaction(async tx => {
			const blob = await this.staged(tx, actor, input);
			const count = Number(blob.expectedParts);
			check(blob.uploadState === 'staged' && Number.isInteger(input.index) && input.index >= 0 && input.index < count);
			check(frame.length === (input.index + 1 === count ? Number(blob.cipherBytes) - (count - 1) * fullFrameBytes : fullFrameBytes));
			const directory = join(this.root, blob.objectPath);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			const path = join(directory, String(input.index));
			const prior = await readFile(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return null; });
			if (prior) { check(prior.equals(frame), 'conflict'); return; }
			const temporary = join(directory, randomUUID());
			try {
				await writeFile(temporary, frame, { mode: 0o600, flag: 'wx' });
				await rename(temporary, path);
			} finally {
				await rm(temporary, { force: true });
			}
		});
	}

	public async finish(actor: string, input: Upload & { manifest: string }) {
		await this.chat.checkChatAvailability(actor, 'write');
		const manifest = tuple(unpack(input.manifest), 5) as Manifest;
		try { validateManifest(manifest); } catch { check(false); }
		const digest = toBase64Url(hashStructure(manifest));
		return this.db.transaction(async tx => {
			const blob = await this.staged(tx, actor, input);
			check(toBase64Url(manifest[0]) === blob.blobId && manifest[1] === blob.streamKind && manifest[3] === Number(blob.expectedParts));
			if (blob.uploadState === 'ready') { check(blob.cipherManifestHash === digest, 'conflict'); return { cipherManifestHash: digest }; }
			check(blob.uploadState === 'staged');
			const hash = createHash('sha384');
			let bytes = 0;
			for (let i = 0; i < manifest[3]; i++) {
				const frame = await readFile(join(this.root, blob.objectPath, String(i))).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') check(false, 'conflict'); throw e; });
				const [salt, tag, cipher] = tuple(unpack(toBase64Url(frame)), 3);
				binary(salt, 16); binary(tag, 32);
				check(binary(cipher).length === Math.min(CHUNK_SIZE, manifest[2] - i * CHUNK_SIZE) + 16);
				const prefix = Buffer.alloc(4);
				prefix.writeUInt32BE(frame.length);
				hash.update(prefix).update(frame);
				bytes += frame.length;
			}
			check(bytes === Number(blob.cipherBytes) && hash.digest('base64url') === toBase64Url(manifest[4]));
			await tx.update(HeartlinkBlob, blob.blobId, { cipherManifestHash: digest, manifest: input.manifest, uploadState: 'ready' });
			return { cipherManifestHash: digest };
		});
	}

	public async get(actor: string, input: Upload, index?: number, reportId?: string, token?: MiAccessToken | null) {
		await this.chat.checkChatAvailability(actor, 'read');
		return this.db.transaction(async tx => {
			const conv = await tx.findOne(HeartlinkConversation, { where: { convId: input.convId }, lock: { mode: 'pessimistic_read' } });
			check(conv, 'denied');
			const blob = await tx.findOneBy(HeartlinkBlob, { blobId: input.blobId, convId: conv.convId });
			check(blob?.messageId && blob.manifest, 'denied');
			const message = await tx.findOneBy(MiChatMessage, { id: blob.messageId, convId: conv.convId });
			if (token && isAgent(token)) {
				check(message?.convSeq, 'denied');
				const grant = await activeGrant(tx, new URL(this.config.url).origin, actor, token.id, token.token);
				check(!conv.roomId && !reportId, 'scope'); checkAgentScope(grant, new URL(this.config.url).origin, conv.convId);
				check(await tx.existsBy(HeartlinkKeyEnvelope, { convId: conv.convId, epoch: message.epoch!, recipientKind: 'agent', recipientId: grant.delegationId }), 'scope');
			}
			if (reportId) {
				check(!conv.roomId && await this.roles.isModerator({ id: actor }), 'denied');
				const appeal = await tx.findOneBy(HeartlinkAbuseAppeal, { reportId });
				if (appeal) {
					const selected = await tx.findBy(HeartlinkAbuseEvidence, { reportId, messageId: blob.messageId, verificationStatus: 'verified' });
					check(selected.some(e => (e.selectedAttachments as [string, number][]).some(([id]) => id === input.blobId)), 'scope');
				}
				const hold = await tx.findOneBy(HeartlinkCaseHold, { reportId, convId: conv.convId, active: true,
					...(appeal ? { messageId: blob.messageId } : { convSeq: message?.convSeq ?? '0' }) });
				const access = await tx.findOneBy(HeartlinkAbuseCase, { reportId, convId: conv.convId });
				check(hold && access, 'denied');
				if (appeal) {
					check((access.accessSnapshot as { assignee?: string }).assignee === actor && !appeal.purgedAt &&
						(!appeal.resolvedAt || appeal.caseHoldUntil && appeal.caseHoldUntil.getTime() > Date.now()), 'scope');
				} else check(access.compatibilityId && (!hold.caseHoldUntil || hold.caseHoldUntil.getTime() > Date.now()) &&
					await tx.existsBy(MiAbuseUserReport, { id: access.compatibilityId, assigneeId: actor, resolved: false }), 'denied');
			} else {
				check(blob.uploadState === 'bound' && message?.wire && message.epoch! >= await accessFloor(tx, actor, conv), 'denied');
			}
			if (index !== undefined) {
				check(Number.isInteger(index) && index >= 0 && index < Number(blob.expectedParts));
				return { manifest: blob.manifest, ciphertext: (await readFile(join(this.root, blob.objectPath, String(index)))).toString('base64url') };
			}
			return { manifest: blob.manifest };
		});
	}

	public async appealPart(tx: EntityManager, convId: string, messageId: string, blobId: string, index: number) {
		const blob = await tx.findOneBy(HeartlinkBlob, { convId, messageId, blobId, uploadState: 'bound' });
		check(blob?.manifest && Number.isSafeInteger(index) && index >= 0 && index < Number(blob.expectedParts), 'scope');
		return { blobId, index, manifest: blob.manifest, ciphertext: (await readFile(join(this.root, blob.objectPath, String(index)))).toString('base64url') };
	}

	public async *evidenceFrames(tx: EntityManager, convId: string, messageId: string, blobId: Uint8Array) {
		const blob = await tx.findOneBy(HeartlinkBlob, { convId, messageId, blobId: toBase64Url(blobId) });
		check(blob && blob.manifest, 'material');
		for (let i = 0; i < Number(blob.expectedParts); i++) {
			try { yield await readFile(join(this.root, blob.objectPath, String(i))); } catch (e) {
				if ((e as NodeJS.ErrnoException).code === 'ENOENT') check(false, 'material');
				throw e;
			}
		}
	}

	public async purge(now = new Date()) {
		const expired = await this.db.manager.findBy(HeartlinkBlob, { uploadState: In(['staged', 'ready', 'released']), referenceExpiry: LessThanOrEqual(now) });
		for (const candidate of expired) {
			await this.db.transaction(async tx => {
				await tx.findOne(HeartlinkConversation, { where: { convId: candidate.convId }, lock: { mode: 'pessimistic_write' } });
				const blob = await tx.findOne(HeartlinkBlob, { where: { blobId: candidate.blobId }, lock: { mode: 'pessimistic_write' } });
				if (!blob || blob.uploadState === 'bound' || blob.referenceExpiry > now) return;
				if (blob.messageId && await tx.existsBy(HeartlinkAbuseEvidence, {
					convId: blob.convId,
					messageId: blob.messageId,
					verificationStatus: 'verified',
					selectedAttachments: Raw(column => `${column} @> CAST(:selectedBlob AS jsonb)`, { selectedBlob: JSON.stringify([[blob.blobId]]) }),
				})) return;
				await rm(join(this.root, blob.objectPath), { recursive: true, force: true });
				await tx.delete(HeartlinkBlob, blob.blobId);
			});
		}
	}
}

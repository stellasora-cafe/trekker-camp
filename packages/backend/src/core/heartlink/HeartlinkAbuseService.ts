/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { CHUNK_SIZE, fromBase64Url, hashStructure, hybridVerify, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor, SelectiveOpening } from '@trekker-camp/heartlink-crypto';
import { DataSource, In, IsNull, LessThan, MoreThan, Not } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { HeartlinkCasePart } from '@/models/HeartlinkCasePart.js';
import { DI } from '@/di-symbols.js';
import { HeartlinkAbuseAppeal, HeartlinkAbuseCase, HeartlinkAbuseEvidence, HeartlinkAbuseSubmission, HeartlinkCaseHold, HeartlinkConversation, HeartlinkKeyEnvelope, MiAbuseUserReport, MiChatMessage, MiUser } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { RoleService } from '@/core/RoleService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { AbuseReportNotificationService } from '@/core/AbuseReportNotificationService.js';
import { ApiError } from '@/server/api/error.js';
import { encodeRequest, freezeAuth, fullDevice, verifyDisclosure } from './case-evidence.js';
import { caseWindow } from './case-window.js';
import type { CaseSlot } from './case-window.js';
import { HeartlinkCaseKeyService } from './HeartlinkCaseKeyService.js';
import { HeartlinkFileService } from './HeartlinkFileService.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { check, errors, lockUsers, pack, pair, tuple, unpack } from './protocol.js';

const day = 86400000;
const placeholder = '心链私聊举报';
type CaseData = { mainId: string; publicKey: string; requestId: string; assignee?: string; latestDeadline?: number; reviewUntil?: number; decision?: string; supplement?: string };
type Frozen = { slot: CaseSlot; history: string | null };
type DeviceProof = { deviceId: string; expiresAt: number; signature: string };
export type AppealRequest = DeviceProof & { userId: string; appealTicket?: string; appealId?: string; convSeq?: string };
export interface Submission extends DeviceProof {
	reportId: string; caseKeyId: string; requestId: string; chatEvidence: string; convId: string; appealId?: string; expectedVersion?: number; round?: number;
}
type Upload = { reportId: string; requestId: string; blobId: string; index: number; ciphertext: string; appealId?: string };
type Decision = { reportId: string; appealId: string; expectedVersion: number; requestId: string; outcome?: string; decision?: string; supplement?: string };

function data(c: HeartlinkAbuseCase) { return c.accessSnapshot as CaseData; }

function notice(a: HeartlinkAbuseAppeal) {
	return { reportId: a.reportId, appealId: a.appealId, convId: a.convId, accusedConvSeqs: a.accusedConvSeqs as string[],
		allowedWindow: [a.allowedMinSeq, a.allowedMaxSeq], maxAppealMessages: a.maxItems, deadlineAt: a.deadlineAt?.toISOString() ?? null };
}

@Injectable()
export class HeartlinkAbuseService {
	constructor(@Inject(DI.db) private db: DataSource, private keys: HeartlinkKeyService, private caseKeys: HeartlinkCaseKeyService,
		private files: HeartlinkFileService, private ids: IdService, private roles: RoleService,
		private events: GlobalEventService, private notifications: AbuseReportNotificationService) {}

	private async frozen(caseKeyId: string, h: HeartlinkCaseHold): Promise<Frozen> {
		const json = await this.caseKeys.decrypt(caseKeyId, ['hold', h.reportId, h.convId, h.convSeq], h.historicalAuth);
		check(typeof json === 'string', 'material');
		const frozen = JSON.parse(json) as Frozen;
		if (h.deleteReceipt) {
			const [stamp, sig] = tuple(unpack(h.deleteReceipt), 2);
			const body = tuple(stamp, 17);
			check(this.keys.verifyControl(stamp, sig) && (frozen.slot.deletedAt === null || frozen.slot.deletedAt === Number(body[8])) && body[4] === 'delete' && body[5] === frozen.slot.messageId &&
				body[2] === h.deleteEventId && body[6] === frozen.slot.fromUserId && toBase64Url(body[1] as Uint8Array) === h.convId, 'material');
			frozen.slot.deletedAt = Number(body[8]); frozen.slot.deleteEventId = h.deleteEventId;
		}
		return frozen;
	}

	private async pop(tx: EntityManager, actor: string, path: string, request: DeviceProof, fields: Cbor) {
		const { device } = await fullDevice(tx, actor, request.deviceId);
		check(request.expiresAt >= Date.now() && request.expiresAt <= Date.now() + 300000 &&
			hybridVerify(this.keys.origin, 'case-device', [actor, device.deviceId, path, request.expiresAt, fields], pair(unpack(request.signature)), pair(unpack(device.signPk))), 'scope');
	}

	private bundle(c: HeartlinkAbuseCase, expiresAt: number, respondent = false) {
		const { publicKey, mainId } = data(c);
		const fields = [1, this.keys.origin, c.caseKeyId, c.reportId, fromBase64Url(c.convId), mainId, respondent ? c.respondentSubject : c.reporterSubject, respondent ? 'respondent' : 'reporter', fromBase64Url(publicKey), expiresAt];
		const signature = this.keys.signCaseBinding(fields);
		return { reportId: c.reportId, caseKeyId: c.caseKeyId, expiresAt, casePublicKey: publicKey, signature: pack(signature), signedBundle: pack([fields, signature]) };
	}

	public async prepare(actor: string, request: DeviceProof & { userId: string; convId: string; messageId: string; requestId: string }) {
		let created: string | null = null;
		try {
			return await this.db.transaction(async tx => {
				await lockUsers(tx, [actor, request.userId]);
				const { convId, messageId, requestId } = request;
				await this.pop(tx, actor, 'prepare', request, [request.userId, convId, messageId, requestId]);
				const conv = await tx.findOneBy(HeartlinkConversation, { convId });
				check(conv && !conv.roomId && actor !== request.userId && [conv.userA, conv.userB].includes(actor) && [conv.userA, conv.userB].includes(request.userId), 'scope');
				const main = await tx.findOneBy(MiChatMessage, { id: messageId, convId, kind: 'message', encryptionVersion: 1, fromUserId: request.userId, toUserId: actor });
				check(main && Number(main.serverCreatedAt) >= Date.now() - 30 * day, 'scope');
				const prior = await tx.getRepository(HeartlinkAbuseCase).createQueryBuilder('c').where('c.reporterSubject = :actor AND c.accessSnapshot ->> \'requestId\' = :requestId', { actor, requestId }).getOne();
				if (prior) {
					check(prior.convId === convId && data(prior).mainId === messageId && prior.createdAt.getTime() + 600000 > Date.now(), 'conflict');
					return this.bundle(prior, prior.createdAt.getTime() + 600000);
				}
				check(await tx.countBy(HeartlinkAbuseCase, { reporterSubject: actor, createdAt: MoreThan(new Date(Date.now() - day)) }) < 5, 'limited');
				const caseKeyId = randomUUID();
				const publicKey = await this.caseKeys.reserve(caseKeyId);
				created = caseKeyId;
				const c = tx.create(HeartlinkAbuseCase, { reportId: this.ids.gen(), reporterSubject: actor, respondentSubject: request.userId, convId, caseKeyId,
					createdAt: new Date(), accessSnapshot: { publicKey, mainId: messageId, requestId }, compatibilityId: null });
				await tx.save(c);
				return this.bundle(c, c.createdAt.getTime() + 600000);
			});
		} catch (error) { if (created) await this.caseKeys.destroy(created); throw error; }
	}

	public async appealAccess(path: string, session: string | null, req: AppealRequest) {
		const actor = req.userId;
		await this.pop(this.db.manager, actor, path, req, hashStructure(encodeRequest({ ...req })));
		const suspended = await this.db.manager.existsBy(MiUser, { id: actor, isSuspended: true });
		const readOutcome = !suspended && session === actor && ['show', 'list'].includes(path);
		check(await this.db.manager.existsBy(HeartlinkAbuseAppeal, { respondentSubject: actor, ...(readOutcome ? {} : { outcome: IsNull() }), noticeAt: MoreThan(new Date(0)) }), 'scope');
		if (path === 'auth' || !session || suspended) {
			check(suspended, 'scope');
			if (path !== 'auth') {
				check(req.appealTicket && Number(this.keys.readCursor(['appeal-only', actor, req.deviceId], req.appealTicket)) > Date.now(), 'scope');
			}
		} else check(session === actor, 'scope');
		return actor;
	}

	public async auth(request: AppealRequest) {
		const actor = await this.appealAccess('auth', null, request);
		return { appealTicket: this.keys.pageCursor(['appeal-only', actor, request.deviceId], String(Date.now() + 300000)) };
	}

	public async list(actor: string) {
		const suspended = await this.db.manager.existsBy(MiUser, { id: actor, isSuspended: true });
		const rows = await this.db.manager.findBy(HeartlinkAbuseAppeal, { respondentSubject: actor, noticeAt: MoreThan(new Date(0)), purgedAt: IsNull(), ...(suspended ? { outcome: IsNull() } : {}) });
		return rows.map(a => ({ ...notice(a), state: a.state, version: a.version, outcome: a.outcome }));
	}

	private async own(tx: EntityManager, actor: string, appealId: string) {
		const a = await tx.findOneBy(HeartlinkAbuseAppeal, { appealId, respondentSubject: actor, outcome: IsNull() });
		check(a?.noticeAt, 'scope');
		return a;
	}

	public async show(actor: string, appealId: string) {
		const suspended = await this.db.manager.existsBy(MiUser, { id: actor, isSuspended: true });
		const a = await this.db.manager.findOneBy(HeartlinkAbuseAppeal, { appealId, respondentSubject: actor, purgedAt: IsNull(), ...(suspended ? { outcome: IsNull() } : {}) });
		check(a?.noticeAt, 'scope');
		const c = await this.db.manager.findOneByOrFail(HeartlinkAbuseCase, { reportId: a.reportId });
		return { ...notice(a), ...(a.outcome ? {} : this.bundle(c, Date.now() + 600000, true)), outcome: a.outcome, decision: a.outcome && data(c).decision ? String(await this.caseKeys.decrypt(c.caseKeyId, [c.reportId, 'decision'], data(c).decision!)) : null, mainMessageId: a.mainMessageId, state: a.state,
			version: a.version, round: a.round, remaining: a.maxItems - a.usedQuota, supplement: data(c).supplement ? String(await this.caseKeys.decrypt(c.caseKeyId, [c.reportId, 'supplement'], data(c).supplement!)) : null };
	}

	public async evidence(actor: string, appealId: string, convSeq?: string, blobId?: string, index?: number, after?: string) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const a = await this.own(tx, actor, appealId);
			if (!convSeq) {
				check(!blobId && index === undefined);
				const holds = await tx.find(HeartlinkCaseHold, { where: { reportId: a.reportId, active: true, convSeq: MoreThan(after ?? '0') }, order: { convSeq: 'ASC' }, take: 51 });
				const items = [];
				for (const h of holds.slice(0, 50)) {
					const { slot } = await this.frozen(a.caseKeyId, h);
					items.push({ convSeq: slot.convSeq, messageId: slot.messageId, kind: slot.kind, fromUserId: slot.fromUserId,
						serverCreatedAt: slot.serverCreatedAt, deleted: Boolean(h.deleteEventId || slot.deletedAt) });
				}
				return { items, hasMore: holds.length > 50, after: items.at(-1)?.convSeq ?? null };
			}
			const hold = await tx.findOneBy(HeartlinkCaseHold, { convId: a.convId, convSeq, reportId: a.reportId, active: true });
			check(hold, 'scope');
			const frozen = await this.frozen(a.caseKeyId, hold);
			const slot = frozen.slot;
			const message = slot.messageId && await tx.findOneBy(MiChatMessage, { id: slot.messageId, convId: a.convId, convSeq });
			const envelopes = message && message.wire ? await tx.findBy(HeartlinkKeyEnvelope, { convId: a.convId, epoch: message.epoch!, recipientKind: 'account', recipientId: actor }) : [];
			if (blobId) {
				check(message && message.wire && envelopes.length && index !== undefined, 'scope');
				return this.files.appealPart(tx, a.convId, message.id, blobId, index);
			}
			return { ...slot, deleteEventId: hold.deleteEventId,
				wire: message && message.wire || null, historicalAuth: frozen.history, envelopes };
		});
	}

	public async uploadPart(actor: string, req: Upload, initial: boolean, proof?: DeviceProof) {
		const { reportId, requestId, blobId, index } = req;
		const bytes = fromBase64Url(req.ciphertext);
		check(fromBase64Url(blobId).length === 16 && bytes.length >= 69 && bytes.length <= CHUNK_SIZE + 73 && Number.isSafeInteger(index) && index >= 0 && index < 100);
		return this.db.transaction(async tx => {
			const c = await tx.findOne(HeartlinkAbuseCase, { where: { reportId }, lock: { mode: 'pessimistic_write' } });
			check(c && (initial ? c.reporterSubject : c.respondentSubject) === actor, 'scope');
			const role = initial ? 'reporter' : 'respondent';
			if (initial) {
				check(proof && !c.compatibilityId && c.createdAt.getTime() + 600000 > Date.now(), 'scope');
				await this.pop(tx, actor, 'upload-part', proof, [reportId, requestId, blobId, index, hashStructure(bytes)]);
			} else {
				const a = await this.own(tx, actor, req.appealId!);
				check(a.reportId === reportId && ['respondent_notified', 'moderator_supplement_requested'].includes(a.state) && a.deadlineAt && a.deadlineAt.getTime() > Date.now(), 'scope');
			}
			const key = { reportId, role, requestId, blobId, index };
			const context = [reportId, role, requestId, blobId, index];
			const old = await tx.findOneBy(HeartlinkCasePart, key);
			if (old) {
				const prior = await this.caseKeys.decrypt(c.caseKeyId, context, old.sealed);
				check(prior instanceof Uint8Array && Buffer.from(bytes).equals(prior), 'conflict');
			} else {
				await tx.delete(HeartlinkCasePart, { reportId, role, expiresAt: LessThan(new Date()) });
				const total = await tx.getRepository(HeartlinkCasePart).sum('size', { reportId, role });
				check((total ?? 0) + bytes.length <= 25 * 1024 * 1024, 'limited');
				await tx.insert(HeartlinkCasePart, { ...key, size: bytes.length, sealed: await this.caseKeys.encrypt(c.caseKeyId, context, bytes), expiresAt: new Date(Date.now() + 600000) });
			}
			return { reportId, blobId, index };
		});
	}

	public async casePart(actor: string, reportId: string, evidenceId: string, blobId: string, index: number) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const c = await tx.findOneBy(HeartlinkAbuseCase, { reportId });
			check(c && data(c).assignee === actor, 'scope');
			const a = await tx.findOneByOrFail(HeartlinkAbuseAppeal, { reportId });
			check(!a.purgedAt && (!a.resolvedAt || a.caseHoldUntil!.getTime() > Date.now()), 'scope');
			const evidence = await tx.findOneBy(HeartlinkAbuseEvidence, { reportId, evidenceId, verificationStatus: 'verified' });
			check(evidence && (evidence.selectedAttachments as [string, number][]).some(([id]) => id === blobId), 'scope');
			const row = await tx.findOneBy(HeartlinkCasePart, { reportId, evidenceId, blobId, index });
			if (!row) return this.files.get(actor, { convId: c.convId, blobId }, index, reportId);
			const bytes = await this.caseKeys.decrypt(c.caseKeyId, [reportId, row.role, row.requestId, blobId, index], row.sealed);
			check(bytes instanceof Uint8Array, 'material');
			return { blobId, index, ciphertext: toBase64Url(bytes) };
		});
	}

	public async submit(actor: string, req: Submission, initial: boolean) {
		const opKind = initial ? 'report' : 'appeal';
		const round = initial ? 0 : req.round;
		check(round !== undefined && Buffer.byteLength(req.chatEvidence, 'base64url') <= 2 * 1024 * 1024);
		const digest = toBase64Url(hashStructure(req.chatEvidence));
		const result = await this.db.transaction(async tx => {
			await lockUsers(tx, [actor]);
			const c = await tx.findOne(HeartlinkAbuseCase, { where: { reportId: req.reportId }, lock: { mode: 'pessimistic_write' } });
			check(c && (initial ? c.reporterSubject : c.respondentSubject) === actor && c.convId === req.convId && c.caseKeyId === req.caseKeyId, 'scope');
			const role = initial ? 'reporter' : 'respondent';
			const binding = [1, this.keys.origin, c.caseKeyId, c.reportId, fromBase64Url(c.convId), data(c).mainId, actor, role, round === 2 ? 'supplement' : opKind, round, req.requestId];
			const { device } = await fullDevice(tx, actor, req.deviceId);
			check(hybridVerify(this.keys.origin, 'case-submit', [binding, hashStructure(unpack(req.chatEvidence))], pair(unpack(req.signature)), pair(unpack(device.signPk))), 'scope');
			const lookup = { actorUserId: actor, reportId: c.reportId, requestId: req.requestId, round, opKind };
			const replay = await tx.findOneBy(HeartlinkAbuseSubmission, lookup);
			if (replay) { check(replay.packageHash === digest, 'conflict'); return { receipt: replay.receipt, notify: false }; }
			const count = await tx.countBy(HeartlinkAbuseSubmission, { actorUserId: actor, opKind, createdAt: MoreThan(new Date(Date.now() - day)), ...(initial ? {} : { reportId: c.reportId }) });
			check(count < 5, 'limited');
			let a = await tx.findOneBy(HeartlinkAbuseAppeal, { reportId: c.reportId });
			if (initial) check(!a && c.createdAt.getTime() + 600000 > Date.now(), 'conflict');
			else check(a && req.appealId === a.appealId && a.version === req.expectedVersion && round === a.round &&
				['respondent_notified', 'moderator_supplement_requested'].includes(a.state) && a.deadlineAt && a.deadlineAt.getTime() >= Date.now(), 'conflict');
			const conv = await tx.findOne(HeartlinkConversation, { where: { convId: c.convId }, lock: { mode: 'pessimistic_write' } });
			check(conv && !conv.roomId, 'material');
			let frozen: Frozen[];
			let stopReasons: string[] = [];
			const mainId = data(c).mainId;
			if (initial) {
				const main = await tx.findOneBy(MiChatMessage, { id: mainId, convId: conv.convId, kind: 'message', fromUserId: c.respondentSubject, toUserId: actor, encryptionVersion: 1 });
				check(main, 'material');
				const window = await caseWindow(tx, this.keys, conv, main);
				stopReasons = window.stopReasons;
				frozen = [];
				for (const slot of window.slots) frozen.push({ slot, history: await freezeAuth(tx, this.keys, conv.convId, slot) });
			} else frozen = await Promise.all((await tx.findBy(HeartlinkCaseHold, { reportId: c.reportId, active: true })).map(h => this.frozen(c.caseKeyId, h)));
			const old = await tx.findBy(HeartlinkAbuseEvidence, { reportId: c.reportId, submitterRole: role });
			const selected = new Set(old.map(e => e.messageId));
			const files = new Map<string, number>();
			for (const item of old) for (const [id, size] of item.selectedAttachments as [string, number][]) files.set(id, size);
			const rows: HeartlinkAbuseEvidence[] = [];
			let statement: string;
			try {
				const [note, openings] = tuple(await this.caseKeys.disclose(c.caseKeyId, binding, req.chatEvidence), 2);
				check(typeof note === 'string' && note.length <= 8192 && Array.isArray(openings) && openings.length <= (initial ? 5 : 40));
				const seen = new Set<string>();
				for (const record of openings) {
					const opening = tuple(record, 9) as SelectiveOpening;
					const item = frozen.find(f => f.slot.messageId === opening[1][2] && f.slot.kind === 'message');
					check(item && !seen.has(opening[1][2]));
					const { slot, history } = item;
					seen.add(opening[1][2]); selected.add(opening[1][2]);
					const users = [conv.userA!, conv.userB!] as [string, string];
					const attachments: [string, number][] = [];
					const caseKeys = this.caseKeys;
					const frameSource = (id: Uint8Array) => this.files.evidenceFrames(tx, c.convId, slot.messageId!, id);
					const { reportId, requestId } = req;
					const boundFrames = async function* (id: Uint8Array) {
						let bytes = 0;
						const key = { reportId, role, requestId, blobId: toBase64Url(id) };
						const staged = await tx.find(HeartlinkCasePart, { where: { ...key, expiresAt: MoreThan(new Date()) }, select: { index: true }, order: { index: 'ASC' } });

						async function* uploaded() {
							for (const [index, part] of staged.entries()) {
								check(part.index === index);
								const row = await tx.findOneByOrFail(HeartlinkCasePart, { ...key, index });
								const value = await caseKeys.decrypt(c!.caseKeyId, [reportId, role, requestId, key.blobId, index], row.sealed);
								check(value instanceof Uint8Array, 'material');
								yield value;
							}
						}

						for await (const frame of staged.length ? uploaded() : frameSource(id)) {
							bytes += frame.byteLength;
							check(bytes <= 25 * 1024 * 1024);
							yield frame;
						}
						const ref = toBase64Url(id);
						files.set(ref, bytes);
						attachments.push([ref, bytes]);
					};
					const body = await verifyDisclosure(tx, this.keys, users, slot, history, opening, boundFrames);
					check([...files.values()].reduce((v, size) => v + size, 0) <= 25 * 1024 * 1024);
					const evidenceId = randomUUID();
					rows.push(tx.create(HeartlinkAbuseEvidence, { ...lookup, evidenceId, actorUserId: actor, submitterRole: role, appealId: a?.appealId ?? null,
						messageId: opening[1][2], convId: c.convId, convSeq: slot.convSeq, serverCreatedAt: String(slot.serverCreatedAt), selectedAttachments: attachments,
						sourceMessageDeletedAt: slot.deletedAt === null ? null : String(slot.deletedAt), caseKeyId: c.caseKeyId,
						packageCiphertext: await this.caseKeys.encrypt(c.caseKeyId, [c.reportId, evidenceId], [body, record]), verifierVersion: '1',
						verificationLevel: opening[8] ? 'peer_verified' : 'sender_body', peerReceipt: opening[8] ? pack(opening[8]) : null,
						verificationStatus: 'verified', accessAuditRef: req.requestId }));
				}
				check(initial ? seen.has(mainId) : selected.size <= 40);
				statement = await this.caseKeys.encrypt(c.caseKeyId, binding, note);
			} catch (error) {
				if (error instanceof Error && 'code' in error && typeof error.code === 'string' && !['MATERIAL_UNAVAILABLE', 'INVALID_HEARTLINK_REQUEST', 'SCOPE_DENIED', 'TAMPERED_REJECTED'].includes(error.code)) throw error;
				const receipt = error instanceof ApiError && error.code === 'MATERIAL_UNAVAILABLE' ? 'material_unavailable'
					: error instanceof ApiError && error.code === 'SCOPE_DENIED' ? 'scope_denied'
					: error instanceof ApiError && error.code === 'INVALID_HEARTLINK_REQUEST' ? 'invalid_request'
					: 'tampered_rejected';
				await tx.delete(HeartlinkCasePart, { reportId: c.reportId, role, requestId: req.requestId, evidenceId: IsNull() });
				await tx.insert(HeartlinkAbuseSubmission, { ...lookup, packageHash: digest, binding: '', receipt });
				return { receipt, notify: false };
			}
			if (initial) {
				const moderators = await this.roles.getModeratorIds({ includeRoot: true, includeAdmins: true, excludeExpire: true });
				const assignee = moderators.find(id => id !== c.reporterSubject && id !== c.respondentSubject);
				check(assignee, 'material');
				await tx.insert(MiAbuseUserReport, { id: c.reportId, targetUserId: c.respondentSubject, reporterId: c.reporterSubject, assigneeId: assignee, comment: placeholder });
				c.compatibilityId = c.reportId; data(c).assignee = assignee;
				data(c).reviewUntil = Date.now() + 30 * day;
				await tx.save(c);
				const primary = frozen.find(f => f.slot.messageId === mainId)!;
				a = await tx.save(tx.create(HeartlinkAbuseAppeal, { reportId: c.reportId, appealId: randomUUID(), convId: c.convId, respondentSubject: c.respondentSubject,
					mainMessageId: mainId, accusedConvSeqs: [primary.slot.convSeq], allowedMinSeq: frozen[0].slot.convSeq, allowedMaxSeq: frozen.at(-1)!.slot.convSeq,
					stopReasons, maxItems: 40, round: 0, state: 'open', openingHead: conv.lastReceiptHash, noticePolicy: 'before_final_decision', usedQuota: 0, caseKeyId: c.caseKeyId, version: 1 }));
				// Hold the window's receipts and historical authorization. Attachment retention follows verified disclosures.
				for (const f of frozen) {
					let deleteReceipt: string | null = null;
					if (f.slot.deleteEventId) {
						const d = await tx.findOneBy(MiChatMessage, { convId: c.convId, id: f.slot.deleteEventId, kind: 'delete', targetId: f.slot.messageId! });
						check(d?.stampBody && d.serverStamp && d.fromUserId === f.slot.fromUserId && this.keys.verifyControl(unpack(d.stampBody), unpack(d.serverStamp)), 'material');
						deleteReceipt = pack([unpack(d.stampBody), unpack(d.serverStamp)]);
					}
					await tx.insert(HeartlinkCaseHold, { reportId: c.reportId, convId: c.convId, convSeq: f.slot.convSeq, messageId: f.slot.messageId,
						historicalAuth: await this.caseKeys.encrypt(c.caseKeyId, ['hold', c.reportId, c.convId, f.slot.convSeq], JSON.stringify(f)),
						deleteEventId: f.slot.deleteEventId, deleteReceipt, active: true });
				}
			} else {
				a!.usedQuota = selected.size;
				if (a!.round === 1) { a!.state = 'appeal_submitted'; a!.version++; await tx.save(a!); }
				a!.state = 'moderator_reviewing'; a!.version++; await tx.save(a!);
			}
			if (rows.length) await tx.save(rows);
			for (const row of rows) for (const [blobId] of row.selectedAttachments as [string, number][]) {
				await tx.update(HeartlinkCasePart, { reportId: c.reportId, role, requestId: req.requestId, blobId }, { evidenceId: row.evidenceId, expiresAt: null });
			}
			await tx.delete(HeartlinkCasePart, { reportId: c.reportId, role, requestId: req.requestId, evidenceId: IsNull() });
			const receipt = JSON.stringify({ reportId: c.reportId, appealId: a!.appealId, state: a!.state, version: a!.version });
			await tx.insert(HeartlinkAbuseSubmission, { ...lookup, packageHash: digest, binding: pack([binding, statement]), receipt, pendingNotice: initial ? 'initial' : 'review' });
			return { receipt, notify: true };
		});
		if (result.receipt === 'tampered_rejected') throw new ApiError(errors.tampered);
		if (result.receipt === 'material_unavailable') throw new ApiError(errors.material);
		if (result.receipt === 'scope_denied') throw new ApiError(errors.scope);
		if (result.receipt === 'invalid_request') throw new ApiError(errors.invalid);
		if (result.notify) await this.deliverNotices(req.reportId);
		return JSON.parse(result.receipt) as { reportId: string; appealId: string; state: string; version: number };
	}

	public async assigned(actor: string, limit: number, untilId?: string) {
		const query = this.db.manager.createQueryBuilder(HeartlinkAbuseAppeal, 'a').innerJoin(HeartlinkAbuseCase, 'c', 'c.reportId = a.reportId')
			.where("c.accessSnapshot ->> 'assignee' = :actor AND a.purgedAt IS NULL", { actor });
		if (untilId) query.andWhere('a.reportId < :untilId', { untilId });
		const appeals = await query.orderBy('a.reportId', 'DESC').take(limit).getMany();
		return appeals.map(a => ({ reportId: a.reportId, appealId: a.appealId, state: a.state, version: a.version, deadlineAt: a.deadlineAt?.toISOString() ?? null }));
	}

	public async timeline(actor: string, reportId: string) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const c = await tx.findOneBy(HeartlinkAbuseCase, { reportId });
			check(c && data(c).assignee === actor, 'scope');
			const a = await tx.findOneByOrFail(HeartlinkAbuseAppeal, { reportId });
			check(!a.purgedAt && (!a.resolvedAt || a.caseHoldUntil!.getTime() > Date.now()), 'scope');
			const holds = await tx.find(HeartlinkCaseHold, { where: { reportId, active: true }, order: { convSeq: 'ASC' } });
			const evidence = await tx.findBy(HeartlinkAbuseEvidence, { reportId });
			const submissions = await tx.find(HeartlinkAbuseSubmission, { where: { reportId }, order: { createdAt: 'ASC' } });
			await tx.insert(HeartlinkAbuseSubmission, { actorUserId: actor, opKind: 'evidence-access', reportId, round: a.round,
				requestId: randomUUID(), packageHash: '', binding: '', receipt: 'assigned-moderator-view' });
			const timeline = [];
			for (const hold of holds) {
				const { slot } = await this.frozen(a.caseKeyId, hold);
				const disclosed = evidence.filter(e => e.convSeq === hold.convSeq);
				const deletedAt = slot.deletedAt;
				const status = slot.kind === 'message' ? deletedAt !== null ? disclosed.length ? 'deleted_verified' : 'deleted_undisclosed' :
					disclosed.length ? 'verified' : 'undisclosed_present' : slot.kind === 'unavailable' ? 'unavailable' : 'control';
				const first = disclosed[0];
				let body: Cbor = null;
				const disclosures = [];
				for (const e of disclosed) {
					const [verified, opening] = tuple(await this.caseKeys.decrypt(c.caseKeyId, [reportId, e.evidenceId], e.packageCiphertext), 2);
					body = verified;
					const fileOpenings = tuple(opening, 9)[7];
					check(Array.isArray(fileOpenings), 'material');
					const selectedAttachments = e.selectedAttachments as [string, number][];
					const attachments = selectedAttachments.map(([blobId, ciphertextBytes]) => {
						const file = fileOpenings.find(f => Array.isArray(f) && f[0] instanceof Uint8Array && toBase64Url(f[0]) === blobId);
						check(file, 'material');
						return { blobId, ciphertextBytes, status: 'verified', fileOpening: pack(file) };
					});
					disclosures.push({ evidenceId: e.evidenceId, role: e.submitterRole, selectedAttachments, peerReceipt: e.peerReceipt, attachments });
				}
				timeline.push({ convSeq: slot.convSeq, messageId: slot.messageId, kind: slot.kind, status, deletedAt, fromUserId: slot.fromUserId, serverCreatedAt: slot.serverCreatedAt,
					text: body && Array.isArray(body) && Array.isArray(body[0]) && typeof body[0][0] === 'string' ? body[0][0] : null, submitterRoles: disclosed.map(e => e.submitterRole),
					body: first ? pack(body) : null, verificationLevel: disclosed.some(e => e.verificationLevel === 'peer_verified') ? 'peer_verified' : first?.verificationLevel ?? null,
					disclosures });
			}
			const statements = [];
			for (const entry of submissions.filter(s => s.binding && ['report', 'appeal'].includes(s.opKind))) {
				const [context, sealed] = tuple(unpack(entry.binding), 2);
				check(typeof sealed === 'string');
				statements.push({ role: entry.opKind, round: entry.round, note: String(await this.caseKeys.decrypt(c.caseKeyId, context, sealed)) });
			}
			return { ...notice(a), round: a.round, allowedMinSeq: a.allowedMinSeq, allowedMaxSeq: a.allowedMaxSeq, version: a.version, state: a.state, outcome: a.outcome, stopReasons: a.stopReasons as string[], timeline, statements,
				tamperedRejections: submissions.filter(s => s.receipt === 'tampered_rejected').map(s => ({ requestId: s.requestId, round: s.round, createdAt: s.createdAt.toISOString(), reason: s.receipt })) };
		});
	}

	public async moderate(actor: string, op: string, req: Decision) {
		const result = await this.db.transaction(async tx => {
			const c = await tx.findOne(HeartlinkAbuseCase, { where: { reportId: req.reportId }, lock: { mode: 'pessimistic_write' } });
			check(c && data(c).assignee === actor, 'scope');
			const a = await tx.findOneByOrFail(HeartlinkAbuseAppeal, { reportId: c.reportId, appealId: req.appealId });
			const key = { reportId: c.reportId, actorUserId: actor, requestId: req.requestId, opKind: op, round: 0 };
			const digest = toBase64Url(hashStructure(encodeRequest({ ...req })));
			const replay = await tx.findOneBy(HeartlinkAbuseSubmission, key);
			if (replay) { check(replay.packageHash === digest, 'conflict'); return { a, receipt: replay.receipt, send: false }; }
			check(a.version === req.expectedVersion && a.state !== 'resolved', 'conflict');
			const now = new Date();
			if (a.deadlineAt && now >= a.deadlineAt) a.state = 'moderator_reviewing';
			if (op === 'notify-respondent' || op === 'request-supplement') {
				const first = op === 'notify-respondent';
				check(first ? a.state === 'open' : a.state === 'moderator_reviewing' && a.round === 1, 'conflict');
				a.round = first ? 1 : 2; a.state = first ? 'respondent_notified' : 'moderator_supplement_requested';
				data(c).reviewUntil = now.getTime() + 30 * day;
				a.noticeAt = now; a.deadlineAt = new Date(now.getTime() + (first ? 14 : 7) * day);
				data(c).latestDeadline = Math.max(data(c).latestDeadline ?? 0, a.deadlineAt.getTime());
				a.caseHoldUntil = new Date(data(c).latestDeadline!);
				await tx.update(HeartlinkCaseHold, { reportId: c.reportId }, { caseHoldUntil: a.caseHoldUntil });
				if (!first && req.supplement) data(c).supplement = await this.caseKeys.encrypt(c.caseKeyId, [c.reportId, 'supplement'], req.supplement);
			} else {
				check(req.outcome && ['upheld', 'modified', 'overturned'].includes(req.outcome));
				check(a.state === 'moderator_reviewing' || req.outcome === 'overturned', 'conflict');
				a.state = 'resolved'; a.resolvedAt = now; a.outcome = req.outcome;
				a.caseHoldUntil = new Date(Math.max(now.getTime(), data(c).latestDeadline ?? 0) + 90 * day);
				if (req.decision) data(c).decision = await this.caseKeys.encrypt(c.caseKeyId, [c.reportId, 'decision'], req.decision);
				await tx.update(HeartlinkCaseHold, { reportId: c.reportId }, { caseHoldUntil: a.caseHoldUntil });
				if (c.compatibilityId) await tx.update(MiAbuseUserReport, c.compatibilityId, { resolved: true, resolvedAs: req.outcome === 'overturned' ? 'reject' : req.outcome === 'upheld' ? 'accept' : null });
			}
			a.version++;
			await tx.save(c); await tx.save(a);
			const receipt = JSON.stringify({ state: a.state, version: a.version });
			await tx.insert(HeartlinkAbuseSubmission, { ...key, packageHash: digest, binding: '', receipt, pendingNotice: op !== 'resolve' ? JSON.stringify(notice(a)) : 'resolved' });
			return { a, receipt, send: true };
		});
		if (result.send) await this.deliverNotices(result.a.reportId);
		return JSON.parse(result.receipt) as { state: string; version: number };
	}

	public async deliverNotices(reportId?: string) {
		const queue = await this.db.manager.find(HeartlinkAbuseSubmission, { where: { ...(reportId ? { reportId } : {}), pendingNotice: Not(IsNull()) },
			order: { createdAt: 'ASC' }, take: 100 });
		for (const { actorUserId, reportId: id, round, opKind, requestId } of queue) {
			await this.db.transaction(async tx => {
				const item = await tx.findOne(HeartlinkAbuseSubmission, { where: { reportId: id, actorUserId, opKind, round, requestId }, lock: { mode: 'pessimistic_write' } });
				if (!item?.pendingNotice) return;
				if (item.pendingNotice === 'initial') {
					const report = await tx.findOneBy(MiAbuseUserReport, { id });
					if (report) await Promise.allSettled([this.notifications.notifyAdminStream([report]), this.notifications.notifyMail([report]), this.notifications.notifySystemWebhook([report], 'abuseReport')]);
				} else {
					const a = await tx.findOneByOrFail(HeartlinkAbuseAppeal, { reportId: id });
					const report = await tx.findOneBy(MiAbuseUserReport, { id });
					if (report) {
						await Promise.allSettled([
							this.notifications.notifyAdminStream([report]),
							...(item.pendingNotice === 'resolved' ? [this.notifications.notifySystemWebhook([report], 'abuseReportResolved')] : []),
						]);
					}
					if (item.pendingNotice !== 'resolved' && item.pendingNotice !== 'review') {
						const { reportId, appealId, convId, accusedConvSeqs, allowedWindow, maxAppealMessages, deadlineAt } = JSON.parse(item.pendingNotice) as ReturnType<typeof notice>;
						this.events.publishMainStream(a.respondentSubject, 'heartlinkAppealNotice', { reportId, appealId, convId, accusedConvSeqs, allowedWindow, maxAppealMessages, deadlineAt });
					}
				}
				item.pendingNotice = null;
				await tx.save(item);
			});
		}
	}

	private async reassignOrphanedCases() {
		const moderators = await this.roles.getModeratorIds({ includeRoot: true, includeAdmins: true, excludeExpire: true });
		if (moderators.length === 0) return;
		const activeMods = new Set(moderators);
		const openCases = await this.db.manager.createQueryBuilder(HeartlinkAbuseCase, 'c')
			.innerJoin(HeartlinkAbuseAppeal, 'a', 'a.reportId = c.reportId')
			.where("a.state <> 'resolved' AND a.purgedAt IS NULL")
			.getMany();
		let cursor = 0;
		for (const candidate of openCases) {
			const current = data(candidate).assignee;
			if (current && activeMods.has(current)) continue;
			const eligible = moderators.filter(id => id !== candidate.reporterSubject && id !== candidate.respondentSubject);
			if (eligible.length === 0) continue;
			const replacement = eligible[cursor++ % eligible.length];
			await this.db.transaction(async tx => {
				const c = await tx.findOne(HeartlinkAbuseCase, { where: { reportId: candidate.reportId }, lock: { mode: 'pessimistic_write' } });
				if (!c) return;
				const existing = data(c).assignee;
				if (existing && activeMods.has(existing)) return;
				data(c).assignee = replacement;
				await tx.save(c);
				if (c.compatibilityId) await tx.update(MiAbuseUserReport, c.compatibilityId, { assigneeId: replacement });
			});
		}
	}

	public async purge(now = new Date()) {
		await this.deliverNotices();
		await this.reassignOrphanedCases();
		await this.db.manager.delete(HeartlinkCasePart, { expiresAt: LessThan(now) });
		const stale = await this.db.manager.createQueryBuilder(HeartlinkAbuseCase, 'c')
			.innerJoin(HeartlinkAbuseAppeal, 'a', 'a.reportId = c.reportId')
			.where("a.state <> 'resolved' AND COALESCE((c.accessSnapshot ->> 'reviewUntil')::bigint, EXTRACT(EPOCH FROM c.createdAt) * 1000 + :interval) <= :now", { interval: 30 * day, now: now.getTime() })
			.getMany();
		for (const candidate of stale) await this.db.transaction(async tx => {
			const c = await tx.findOneOrFail(HeartlinkAbuseCase, { where: { reportId: candidate.reportId }, lock: { mode: 'pessimistic_write' } });
			const a = await tx.findOneByOrFail(HeartlinkAbuseAppeal, { reportId: c.reportId });
			const latest = data(c).latestDeadline ?? 0;
			if (a.state === 'resolved' || latest > now.getTime() || (data(c).reviewUntil ?? c.createdAt.getTime() + 30 * day) > now.getTime()) return;
			a.state = 'resolved'; a.outcome = 'overturned'; a.version++; a.resolvedAt = now;
			a.caseHoldUntil = new Date(now.getTime() + 90 * day);
			await tx.save(a);
			await tx.update(HeartlinkCaseHold, { reportId: c.reportId }, { caseHoldUntil: a.caseHoldUntil });
			if (c.compatibilityId) await tx.update(MiAbuseUserReport, c.compatibilityId, { resolved: true, resolvedAs: 'reject' });
			await tx.insert(HeartlinkAbuseSubmission, { actorUserId: 'system', opKind: 'hold-review', reportId: c.reportId, round: a.round,
				requestId: randomUUID(), packageHash: '', binding: '', receipt: 'expired-without-adverse-action', pendingNotice: 'resolved' });
		});
		const overdue = await this.db.manager.findBy(HeartlinkAbuseAppeal, { deadlineAt: LessThan(now), state: In(['respondent_notified', 'moderator_supplement_requested']) });
		for (const a of overdue) await this.db.transaction(async tx => {
			await tx.findOneOrFail(HeartlinkAbuseCase, { where: { reportId: a.reportId }, lock: { mode: 'pessimistic_write' } });
			await tx.update(HeartlinkAbuseAppeal, { appealId: a.appealId, version: a.version, state: a.state }, { state: 'moderator_reviewing', version: a.version + 1 });
		});
		const pending = await this.db.manager.findBy(HeartlinkAbuseCase, { compatibilityId: IsNull(), createdAt: LessThan(new Date(now.getTime() - 600000)) });
		const closed = await this.db.manager.findBy(HeartlinkAbuseAppeal, { state: 'resolved', purgedAt: IsNull(), caseHoldUntil: LessThan(now) });
		for (const id of new Set([...pending, ...closed].map(c => c.reportId))) {
			await this.db.transaction(async tx => {
				const c = await tx.findOne(HeartlinkAbuseCase, { where: { reportId: id }, lock: { mode: 'pessimistic_write' } });
				if (!c) return;
				const a = await tx.findOneBy(HeartlinkAbuseAppeal, { reportId: id });
				if (a && (a.state !== 'resolved' || a.purgedAt || !a.caseHoldUntil || a.caseHoldUntil >= now)) return;
				await this.caseKeys.destroy(c.caseKeyId);
				if (!a) {
					// Keep attempt counters through their rolling 24-hour window after reservation keys expire.
					if (c.createdAt.getTime() + 600000 + day <= now.getTime()) await tx.delete(HeartlinkAbuseCase, id);
					return;
				}
				for (const model of [HeartlinkCasePart, HeartlinkAbuseEvidence, HeartlinkCaseHold, HeartlinkAbuseSubmission]) await tx.delete(model, { reportId: id });
				await tx.update(HeartlinkAbuseAppeal, a.appealId, { purgedAt: now, respondentSubject: '', convId: '', mainMessageId: '', openingHead: '',
					accusedConvSeqs: [], allowedMinSeq: '0', allowedMaxSeq: '0', stopReasons: [], caseKeyId: '' });
				if (c.compatibilityId) await tx.delete(MiAbuseUserReport, c.compatibilityId);
				await tx.update(HeartlinkAbuseCase, id, { accessSnapshot: {}, reporterSubject: '', respondentSubject: '', convId: '', caseKeyId: '' });
			});
		}
	}
}

export async function detachCaseActor(tx: EntityManager, userId: string) {
	// The account deletion queue also handles remote and already removed users.
	await tx.findOne(MiUser, { where: { id: userId }, select: { id: true }, lock: { mode: 'pessimistic_write' } });
	const cases = await tx.find(HeartlinkAbuseCase, { where: [{ reporterSubject: userId }, { respondentSubject: userId }], order: { reportId: 'ASC' }, lock: { mode: 'pessimistic_write' } });
	for (const c of cases) {
		const anonymous = 'anonymous-' + randomUUID();
		if (c.reporterSubject === userId) c.reporterSubject = anonymous;
		if (c.respondentSubject === userId) {
			c.respondentSubject = anonymous;
			await tx.update(HeartlinkAbuseAppeal, { reportId: c.reportId }, { respondentSubject: anonymous });
		}
		await tx.update(HeartlinkAbuseEvidence, { reportId: c.reportId, actorUserId: userId }, { actorUserId: anonymous });
		await tx.update(HeartlinkAbuseSubmission, { reportId: c.reportId, actorUserId: userId }, { actorUserId: anonymous });
		await tx.insert(HeartlinkAbuseSubmission, { reportId: c.reportId, actorUserId: anonymous, opKind: 'account-deletion', round: 0,
			requestId: randomUUID(), packageHash: '', binding: '', receipt: 'anonymized' });
		await tx.save(c);
	}
	const assignedCases = await tx.createQueryBuilder(HeartlinkAbuseCase, 'c')
		.where("c.accessSnapshot ->> 'assignee' = :userId", { userId })
		.orderBy('c.reportId', 'ASC')
		.setLock('pessimistic_write')
		.getMany();
	for (const c of assignedCases) {
		delete data(c).assignee;
		await tx.save(c);
		if (c.compatibilityId) await tx.update(MiAbuseUserReport, c.compatibilityId, { assigneeId: null });
	}
}

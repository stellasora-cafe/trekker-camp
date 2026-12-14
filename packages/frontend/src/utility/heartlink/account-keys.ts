/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { ThresholdVaultClient } from '@trekker-camp/heartlink-vault';
import { deviceRows, eventOf, nextDirectorySignature, pair } from './directory.js';
import type { Directory, DirectoryClient } from './directory.js';
import type { entities } from 'misskey-js';
import type { ClientConfig, FreshnessOptions, PinChange, PinRegistration, RegisterBatch, WitnessPin } from '@trekker-camp/heartlink-vault';
import type { AccountStore } from './idb-store.js';
import type { ApiTransport } from './transport.js';

type Hybrid = hl.HybridPair;
type PrepareMode = 'setup' | 'unlock' | 'rotate' | 'reset';
type RecoverySlot = 'recovery-code' | 'webauthn-prf';
type Root = readonly [number, Uint8Array, Hybrid, Hybrid];
type LocalKeys = readonly [Root, Uint8Array, string, Hybrid, Hybrid, Uint8Array, Uint8Array, number];
export type VaultPins = Pick<ClientConfig, 'profileId' | 'providerId' | 'nodeKeys'>;
type PinJournal = readonly [PinRegistration['binding'], string, readonly Uint8Array[], hl.Sealed, hl.Sealed];
interface Registration {
	deviceId: string; deviceCert: string; proofOfPossession: string; ik: string; inboxBundle: string; inboxArchive: string;
	archiveSignature: string; rootBlob: hl.Sealed; rootBlobHash: Uint8Array; opaqueAccountId: string; directorySignature: string;
}
export const pack = (value: hl.Cbor) => hl.toBase64Url(hl.encodeCbor(value));
export const unpack = (text: string) => hl.decodeCbor(hl.fromBase64Url(text));

export class AccountKeys {
	private preparingRegistration?: {
		vault: ThresholdVaultClient;
		change?: ReturnType<AccountKeys['fetchChange']>;
	};
	private preparation?: {
		mode: PrepareMode; createdAt: number; vault: ThresholdVaultClient; expires: ReturnType<typeof globalThis.setTimeout>;
		registration?: Awaited<ReturnType<AccountKeys['createRegistration']>>;
		backup?: Awaited<ReturnType<AccountKeys['fetchRecovery']>>;
		retry?: boolean;
		change?: Awaited<ReturnType<AccountKeys['fetchChange']>>;
	};

	constructor(readonly origin: string, readonly userId: string, readonly store: AccountStore, private pins?: VaultPins, private readonly staging = false) {}

	async localState() {
		const onboarding = await this.store.loadSecret('onboarding');
		const flags = await this.store.transaction('readonly', async tx => {
			const has = async (id: string) => Boolean(await tx.get('secret:' + id));
			return { active: await has('active-device'), retired: await has('retired-device'), rotation: await has('rotation'),
				recovery: await has('recovery-device'), prepared: await has('pin-journal') };
		});
		const pendingAction: 'setup' | 'reset' | 'rotate' | 'unlock' | null = onboarding
			? (hl.decodeCbor(onboarding) as readonly hl.Cbor[])[1] ? 'reset' : 'setup'
			: flags.retired || flags.recovery ? 'unlock' : flags.rotation ? 'rotate' : null;
		return { storageMode: this.store.storageMode, hasIdentity: flags.active && !flags.retired && !onboarding, hasPendingOnboarding: Boolean(onboarding),
			pendingAction, pinPrepared: pendingAction === 'unlock' ? flags.recovery : !!pendingAction && flags.prepared };
	}

	async checkDevice(dir: DirectoryClient) {
		const local = await this.localState();
		if (!local.hasIdentity) return local;
		const [root, , deviceId] = await this.keys();
		const active = (d: Directory['devices'][number]) => d.deviceId === deviceId && !d.revokedAt &&
			Number((unpack(d.ownerCert) as readonly [readonly hl.Cbor[]])[0][7]) > Date.now();
		const devices = await dir.api<entities.HeartlinkDevicesListResponse>('heartlink/devices/list', {}, dir.signal);
		if (devices.some(active)) return local;
		// A failed list request or a stale response must never retire local keys.
		const current = await dir.get(this.userId);
		if (current.identity.ik === pack(root[2]) && current.devices.some(active)) return local;
		if ((await this.keys())[2] === deviceId) {
			await this.store.saveSecret('retired-device', hl.encodeCbor(deviceId));
			await this.discardRetiredRotation();
		}
		return this.localState();
	}

	async keys() {
		const raw = await this.store.loadSecret(this.staging ? 'reset-identity' : 'identity');
		if (!raw) throw new Error('UPGRADE_REQUIRED');
		try {
			return hl.decodeCbor(raw) as LocalKeys;
		} finally {
			raw.fill(0);
		}
	}

	private provision(bk: Uint8Array, root: Root, inbox: Uint8Array, inboxGen: number, opId: string) {
		const dk = hl.generateHybridSignKeyPair();
		const deviceKem = hl.xwingKeyGen();
		const deviceId = hl.toBase64Url(hl.randomBytes(16));
		const data: LocalKeys = [root, bk, deviceId, dk.publicKey, dk.secretKey, deviceKem.secretKey, inbox, inboxGen];
		// A device clock slightly ahead of the server must not produce a not-yet-valid certificate.
		const now = Date.now() - 60000;
		const body = [this.userId, root[0], deviceId, 'full', dk.publicKey, deviceKem.publicKey, now, now + 365 * 86400000, 1] as const;
		const cert = [body, hl.hybridSign(this.origin, 'device', body, root[3])] as const;
		const proof = hl.hybridSign(this.origin, 'device-possession', [this.userId, root[0], deviceId, opId, hl.hashStructure(cert)], dk.secretKey);
		return { data: hl.encodeCbor(data), device: { deviceId, deviceCert: pack(cert), proofOfPossession: pack(proof) } };
	}

	private async issueInbox(root: Root, inboxGen: number) {
		const inbox = hl.xwingKeyGen();
		const now = Date.now() - 60000;
		const fields = [this.userId, root[0], inboxGen, inbox.publicKey, now, now + 30 * 86400000, 1] as const;
		const bundle = [...fields, hl.hybridSign(this.origin, 'inbox', fields, root[3])] as const;
		const archive = await hl.seal(root[1], this.origin, ['inbox-archive', this.userId, root[0], inboxGen], inbox.secretKey);
		const archiveSig = hl.hybridSign(this.origin, 'inbox-archive', [this.userId, root[0], inboxGen, hl.hashStructure(bundle), hl.hashStructure(archive)], root[3]);
		return { inbox, bundle, archive, archiveSig };
	}

	async inboxFor(dir: DirectoryClient, generation?: number) {
		const [root, , , , , , local, localGen] = await this.keys();
		if (generation === undefined || generation === localGen) return { inbox: local, gen: localGen };
		hl.requireValid(Number.isSafeInteger(generation) && generation > 0);
		const objectId = root[0] + '-' + generation;
		const cacheId = 'inbox-key:' + objectId;
		const cached = await this.store.loadSecret(cacheId);
		if (cached) return { inbox: cached, gen: generation };
		// The archive is authenticated by the account root and bound to both generations.
		// Old epochs keep their original generation after the recipient renews the inbox.
		const row = await this.getBlob(dir, 'inbox-archive', objectId, 1);
		const inbox = await hl.open(root[1], this.origin, ['inbox-archive', this.userId, root[0], generation], unpack(row.ciphertext) as hl.Sealed);
		await this.store.saveSecret(cacheId, inbox);
		return { inbox, gen: generation };
	}

	async renewInbox(dir: DirectoryClient, auth?: { password: string; token?: string }) {
		const current = await dir.get(this.userId);
		const { identity } = current;
		const [root, , deviceId] = await this.keys();
		hl.requireValid(root[0] === identity.identityGen && pack(root[2]) === identity.ik, 'IDENTITY_CHANGED');
		hl.requireValid(current.devices.some(device => device.deviceId === deviceId && !device.revokedAt), 'DEVICE_REVOKED');
		if (current.activeInboxBundle === identity.inboxBundle) return false;
		hl.requireValid(Number((unpack(identity.inboxBundle) as hl.Cbor[])[5]) <= Date.now(), 'REKEY_REQUIRED');
		if (!auth) return true;
		const { inbox, bundle, archive, archiveSig } = await this.issueInbox(root, identity.inboxGen + 1);
		try {
			const [, committed] = eventOf(current.kt.event);
			const next = [...committed];
			next[0] = identity.directoryRev + 1;
			next[3] = identity.inboxGen + 1;
			next[4] = hl.hashStructure(bundle);
			next[5] = identity.securityRev + 1;
			// The existing rotation operation revokes delegations in the same transaction.
			next[7] = hl.T(this.origin, 'grant-access', []);
			next[8] = new hl.SparseMerkleTree(this.origin, 'kt-conv').root;
			const directorySignature = nextDirectorySignature(this, current, 'inbox', next, root[3]);
			await dir.api('heartlink/identity/rotate-inbox', {
				...auth, opId: crypto.randomUUID(), expectedDirectoryRev: identity.directoryRev, expectedSecurityRev: identity.securityRev,
				inboxBundle: pack(bundle), inboxArchive: pack(archive), archiveSignature: pack(archiveSig), directorySignature,
			}, dir.signal);
			return false;
		} finally {
			inbox.secretKey.fill(0);
		}
	}

	async generate(opId: string, gen = 1, existingOpaqueId?: string): Promise<Registration> {
		const previous = await this.store.loadSecret(this.staging ? 'reset-registration' : 'registration');
		if (previous) {
			const [oldId, receipt] = hl.decodeCbor(previous) as readonly [string, ReadonlyMap<string, hl.Cbor>];
			hl.requireValid(oldId === opId, 'HEARTLINK_CONFLICT');
			return Object.fromEntries(receipt) as unknown as Registration;
		}
		const draft = this.preparation?.registration;
		const prepared = draft?.opId === opId && draft.gen === gen && draft.existingOpaqueId === existingOpaqueId ? draft : undefined;
		if (prepared && this.preparation) this.preparation.registration = undefined;
		const { result, data } = prepared ?? await this.createRegistration(opId, gen, existingOpaqueId);
		try {
			await this.store.saveIdentity(data, hl.encodeCbor([opId, new Map(Object.entries(result))]), undefined, this.staging);
			return result;
		} finally {
			data.fill(0);
		}
	}

	private async createRegistration(opId: string, gen: number, existingOpaqueId?: string) {
		const bk = hl.randomBytes(32);
		const ik = hl.generateHybridSignKeyPair();
		const root: Root = [gen, hl.randomBytes(32), ik.publicKey, ik.secretKey];
		const { inbox, bundle, archive, archiveSig } = await this.issueInbox(root, 1);
		const rootBlob = await hl.seal(bk, this.origin, ['root', this.userId, gen], hl.encodeCbor(root));
		const { device, data } = this.provision(bk, root, inbox.secretKey, 1, opId);
		const opaque = existingOpaqueId ? hl.fromBase64Url(existingOpaqueId) : hl.randomBytes(32);
		const devices = hl.T(this.origin, 'device', [[device.deviceId, hl.hashStructure(unpack(device.deviceCert)), 'active']]);
		const value = [1, gen, hl.hashStructure(ik.publicKey), 1, hl.hashStructure(bundle), 1, devices, hl.T(this.origin, 'grant-access', []), new hl.SparseMerkleTree(this.origin, 'kt-conv').root];
		const event = ['heartlink-directory-v1', 'register', opaque, gen, 1, new Uint8Array(48), hl.sha384(hl.domainEncode(this.origin, 'directory-value', [value]))];
		const result = { ...device, ik: pack(ik.publicKey), inboxBundle: pack(bundle), inboxArchive: pack(archive), archiveSignature: pack(archiveSig), rootBlob,
			rootBlobHash: hl.hashStructure(rootBlob), opaqueAccountId: hl.toBase64Url(opaque), directorySignature: pack(hl.hybridSign(this.origin, 'kt-event', event, ik.secretKey)) };
		return { opId, gen, existingOpaqueId, data, result };
	}

	private vault(api: ApiTransport, signal: AbortSignal, timeoutMs?: number) {
		if (!this.pins) throw new Error('VAULT_UNCONFIGURED');
		return new ThresholdVaultClient({
			...this.pins, origin: this.origin, userId: this.userId, timeoutMs,
			ticket: async (nodeId, op, hello) => {
				const response = await api<entities.HeartlinkVaultTicketResponse>('heartlink/vault/ticket', { nodeId, op, clientHello: pack(hello) }, signal);
				return response.hello === undefined ? unpack(response.ticket) : { hello: unpack(response.hello) as hl.ServerHello };
			},
			transport: async input => {
				const req = new Request(input);
				const url = new URL(req.url);
				hl.requireValid(url.origin === this.origin && url.pathname.startsWith('/heartlink-vault/v1/nodes/'));
				return globalThis.fetch(req, { signal: AbortSignal.any([signal, req.signal]), redirect: 'error', credentials: 'omit', cache: 'no-store' });
			},
		});
	}

	async changePin(api: ApiTransport, signal: AbortSignal, pin: string, rootBlobHash: Uint8Array, expectedActiveGen: number,
		backup?: (r: PinRegistration) => Promise<void>, relay?: RegisterBatch) {
		const [root, bk] = await this.keys();
		if (this.store.storageMode === 'memory_only') throw new Error('STORAGE_UNAVAILABLE');
		const vault = this.vault(api, signal);
		if (this.preparation?.mode === 'rotate' || this.preparation?.mode === 'reset') this.takePreparation(this.preparation.mode, vault);
		const options = {
			pin, bk, rootBlobHash, management: { keyId: this.userId, secret: root[3] },
			savePending: async ({ registration: r, localJournal }: PinChange) => {
				await this.store.saveSecret('pin-journal', hl.encodeCbor([r.binding, r.slotId, r.commitments, r.wrappedBK, localJournal]), true);
				await backup?.(r);
			},
		};
		try {
			const registration = expectedActiveGen === 0 ? await vault.registerPin(options, relay) : await vault.rotatePin(expectedActiveGen, options, relay);
			return await this.finishPinChange(registration);
		} finally {
			vault.close();
		}
	}

	private async pendingPin(): Promise<PinChange> {
		const raw = await this.store.loadSecret('pin-journal');
		hl.requireValid(raw);
		const [binding, slotId, commitments, wrappedBK, localJournal] = hl.decodeCbor(raw) as PinJournal;
		return { registration: { binding, slotId, commitments, wrappedBK }, localJournal };
	}

	async resumePin(api: ApiTransport, signal: AbortSignal, backup?: (r: PinRegistration) => Promise<void>) {
		const { registration, localJournal } = await this.pendingPin();
		const [, bk] = await this.keys();
		await backup?.(registration);
		const result = await this.vault(api, signal).resumePinChange(bk, { registration, localJournal });
		return this.finishPinChange(result);
	}

	private async finishPinChange(registration: PinRegistration, activating = false) {
		await this.store.saveSecret('last-pin-registration', hl.encodeCbor([registration.binding, registration.slotId, registration.commitments, registration.wrappedBK]));
		// A new or reset device clears the journal in the same transaction that activates it.
		if (!activating) await this.store.transaction('readwrite', async tx => tx.remove('secret:pin-journal'));
		return registration;
	}

	async recoverPin(api: ApiTransport, signal: AbortSignal, pin: string, registration: PinRegistration, backup: RecoveryBackup) {
		const vault = this.vault(api, signal);
		const [order, head] = await Promise.all([vault.recoveryOrder(), vault.readVerifiedManifestHead()]);
		return { ...await this.restoreWithPin(vault, pin, registration, backup, order), head };
	}

	private async restoreWithPin(vault: ThresholdVaultClient, pin: string, registration: PinRegistration, backup: RecoveryBackup, order: readonly hl.NodeId[]) {
		hl.requireValid(hl.sameCbor(hl.hashStructure(backup.rootBlob), registration.binding[5]));
		const bk = await vault.recoverWithPin(pin, registration, order);
		return this.restore(bk, backup);
	}

	private async restore(bk: Uint8Array, backup: RecoveryBackup) {
		const { identityGen, rootBlob, inboxArchive, inboxGen, opId } = backup;
		const root = hl.decodeCbor(await hl.open(bk, this.origin, ['root', this.userId, identityGen], rootBlob)) as Root;
		hl.requireValid(root[0] === identityGen);
		const inbox = await hl.open(root[1], this.origin, ['inbox-archive', this.userId, identityGen, inboxGen], inboxArchive);
		const { data, device } = this.provision(bk, root, inbox, inboxGen, opId);
		await this.store.saveIdentity(data, undefined, hl.encodeCbor([opId, device.deviceCert, device.proofOfPossession]), this.staging);
		return device;
	}

	async wrapSlot(slotId: string, type: RecoverySlot, prf?: Uint8Array) {
		const secret = type === 'recovery-code' ? hl.randomBytes(32) : prf;
		hl.bytes(secret, 32);
		const [, bk] = await this.keys();
		const ctx = [this.userId, slotId, type];
		const key = hl.hkdfSha256(secret, this.origin, 'recovery-slot', ctx);
		try {
			return { recoveryCode: type === 'recovery-code' ? hl.toBase64Url(secret) : null, slot: await hl.seal(key, this.origin, ctx, bk) };
		} finally {
			key.fill(0);
		}
	}

	async recoverSlot(slotId: string, type: RecoverySlot, secret: Uint8Array, slot: hl.Sealed, backup: RecoveryBackup) {
		hl.bytes(secret, 32);
		const ctx = [this.userId, slotId, type];
		const key = hl.hkdfSha256(secret, this.origin, 'recovery-slot', ctx);
		try {
			return await this.restore(await hl.open(key, this.origin, ctx, slot), backup);
		} finally {
			key.fill(0);
		}
	}

	private async getBlob(dir: DirectoryClient, kind: string, objectId: string, revision: number) {
		const row = await dir.api<entities.HeartlinkVaultBlobsGetResponse>('heartlink/vault/blobs/get', {
			kind, objectId, revision, ...(kind === 'pin-slot' ? { includePinUpdates: true } : {}),
		}, dir.signal);
		hl.requireValid(row.userId === this.userId && row.kind === kind && row.objectId === objectId && row.revision === revision);
		return row;
	}

	private verifyBlob(row: entities.HeartlinkVaultBlobsGetResponse, directory: Directory) {
		const valid = directory.devices.some(d => {
			const [cert, sig] = unpack(d.ownerCert) as readonly [readonly hl.Cbor[], Hybrid];
			const fields = [this.userId, row.kind, row.objectId, row.prevHash, row.providerId, row.keyGen, d.deviceId, row.ciphertext, row.opId];
			return cert[0] === this.userId && cert[1] === directory.identity.identityGen && cert[2] === d.deviceId && cert[3] === 'full' &&
				hl.hybridVerify(this.origin, 'device', cert, sig, pair(directory.identity.ik)) &&
				row.headHash === hl.toBase64Url(hl.hashStructure([fields, row.writerSig])) &&
				hl.hybridVerify(this.origin, 'vault-blob', fields, pair(row.writerSig), cert[4] as Hybrid);
		});
		hl.requireValid(valid);
	}

	private async signedBlob(kind: string, objectId: string, keyGen: number, blob: string, opId: string,
		expectedHead = hl.toBase64Url(new Uint8Array(48))) {
		const [, , deviceId, , secret] = await this.keys();
		const providerId = this.pins?.providerId ?? 'account';
		const fields = [this.userId, kind, objectId, expectedHead, providerId, keyGen, deviceId, blob, opId];
		const signature = pack(hl.hybridSign(this.origin, 'vault-blob', fields, secret));
		return { request: { kind, objectId, expectedHead, deviceId, providerId, keyGen, blob, signature, opId }, hash: hl.toBase64Url(hl.hashStructure([fields, signature])) };
	}

	private async putBlob(dir: DirectoryClient, kind: string, objectId: string, keyGen: number, blob: string, opId: string,
		expectedHead?: string, auth?: { password?: string; token?: string }, pinRelay?: string) {
		const { request, hash } = await this.signedBlob(kind, objectId, keyGen, blob, opId, expectedHead);
		const row = await dir.api<entities.HeartlinkVaultBlobsPutResponse>('heartlink/vault/blobs/put', {
			...request, ...(pinRelay ? { pinRelay } : {}), ...(auth?.password ? { password: auth.password } : {}), ...(auth?.token ? { token: auth.token } : {}),
		}, dir.signal);
		hl.requireValid(row.headHash === hash && row.ciphertext === blob && row.opId === opId);
		return row;
	}

	private async writeSlot(dir: DirectoryClient, pin: string, rootHash: Uint8Array, gen: number, opId: string, old?: entities.HeartlinkVaultBlobsGetResponse, auth?: { password?: string; token?: string }) {
		const objectId = String(gen);
		const revision = (old?.revision ?? 0) + 1;
		let recoveryCode: string | null = null;
		let blob: string;
		if (this.pins) {
			const raw = await this.store.loadSecret('last-pin-registration');
			const cached = raw && (hl.decodeCbor(raw) as PinSlot)[0];
			const resumed = await this.store.loadSecret('pin-operation');
			let active: number;
			let batch = false;
			if (resumed) {
				const [id, activeGen] = hl.decodeCbor(resumed) as [string, number];
				hl.requireValid(id === opId, 'HEARTLINK_CONFLICT');
				active = activeGen;
			} else {
				// The first identity can only register generation one. Each node rejects a non-empty slot.
				const status = this.preparedChange(old ? 'rotate' : 'reset') ?? (gen === 1 && !old ? null : await this.vault(dir.api, dir.signal).activeSlot());
				const attestation = status?.binding;
				active = attestation ? Number(attestation[0]) : 0;
				if (old) {
					// Rejoining an empty node requires fresh evidence from the other two.
					batch = !!attestation && !!status?.complete;
					const slot = unpack(old.ciphertext) as PinSlot | readonly ['recovery-code'];
					hl.requireValid(slot[0] === 'recovery-code' ? !attestation : attestation && hl.sameCbor(slot[0].slice(3), attestation));
				}
				await this.store.saveSecret('pin-operation', hl.encodeCbor([opId, active]), true);
			}
			if (!cached || cached[3] !== active + 1 || !hl.sameCbor(cached[5], rootHash)) {
				// Publish the wrapped BK before the nodes retire the previous PIN.
				const { nodeKeys, profileId } = this.pins;
				const upload = (r: PinRegistration, pinRelay?: string) => {
					const slot = pack([r.binding, r.slotId, r.commitments, r.wrappedBK]);
					return this.putBlob(dir, 'pin-slot', objectId, revision, slot, opId, old?.headHash, auth, pinRelay);
				};
				const publish = async (r: PinRegistration) => { await upload(r); };
				const relay: RegisterBatch = async (r, sealed) => {
					const row = await upload(r, pack([profileId, [nodeKeys.vps, nodeKeys.cf, nodeKeys.vercel], sealed]));
					return row.pinReceipts === undefined ? null : unpack(row.pinReceipts);
				};
				if (await this.store.loadSecret('pin-journal')) await this.resumePin(dir.api, dir.signal, publish);
				else {
					hl.requireValid(/^\d{6}$/.test(pin), 'HEARTLINK_CONFLICT');
					await this.changePin(dir.api, dir.signal, pin, rootHash, active, batch ? undefined : publish, batch ? relay : undefined);
				}
				return { recoveryCode: null };
			}
			hl.requireValid(raw);
			blob = hl.toBase64Url(raw);
		} else {
			const id = 'pending-slot:' + opId;
			const previous = await this.store.loadSecret(id);
			if (previous) {
				[recoveryCode, blob] = hl.decodeCbor(previous) as [string, string];
			} else {
				const wrapped = await this.wrapSlot(opId, 'recovery-code');
				recoveryCode = wrapped.recoveryCode;
				blob = pack(['recovery-code', opId, wrapped.slot, rootHash]);
				await this.store.saveSecret(id, hl.encodeCbor([recoveryCode, blob]), true);
			}
		}
		await this.putBlob(dir, 'pin-slot', objectId, revision, blob, opId, old?.headHash, auth);
		return { recoveryCode };
	}

	private async initialPin(dir: DirectoryClient, reg: Registration, input: OnboardingInput, opId: string, identity: { expectedDirectoryRev: number; expectedSecurityRev: number }, active: number, resume: boolean) {
		const [root, bk] = await this.keys();
		const vault = this.vault(dir.api, dir.signal);
		const gen = root[0];
		this.takePreparation(input.reset ? 'reset' : 'setup', vault);
		const { nodeKeys, providerId, profileId } = vault.config;
		try {
			const publish: RegisterBatch = async (r, sealed) => {
				const slot = pack([r.binding, r.slotId, r.commitments, r.wrappedBK]);
				const rootWrite = await this.signedBlob('root', String(gen), gen, pack(reg.rootBlob), 'root-' + opId);
				const slotWrite = await this.signedBlob('pin-slot', String(gen), 1, slot, 'slot-' + opId);
				const initialVault = pack([providerId, profileId, reg.deviceId, rootWrite.request.blob, rootWrite.request.signature,
					slot, slotWrite.request.signature, [nodeKeys.vps, nodeKeys.cf, nodeKeys.vercel], sealed]);
				const response = await dir.api<entities.HeartlinkIdentityRegisterResponse>('heartlink/identity/register', { ...identity, initialVault }, dir.signal);
				hl.requireValid(response.directoryRev === identity.expectedDirectoryRev + 1 && response.securityRev === identity.expectedSecurityRev + 1 && typeof response.ktRef === 'string');
				if (response.initialVault === undefined) {
					// Older sites accept the identity only. Reuse the signed blobs and the
					// same journal, then send each sealed share directly to its node.
					await this.store.saveSecret('pin-operation', hl.encodeCbor(['slot-' + opId, r.binding[2]]), true);
					await this.putBlob(dir, 'root', String(gen), gen, rootWrite.request.blob, rootWrite.request.opId);
					await this.putBlob(dir, 'pin-slot', String(gen), 1, slot, slotWrite.request.opId);
					return null;
				}
				const [rootHash, slotHash, receipts] = unpack(response.initialVault) as readonly hl.Cbor[];
				hl.requireValid(rootHash === rootWrite.hash && slotHash === slotWrite.hash);
				return receipts;
			};
			const register = active > 0 ? vault.rotatePin.bind(vault, active) : vault.registerPin.bind(vault);
			const result = resume ? await vault.resumePinChange(bk, await this.pendingPin(), publish) : await register({
				pin: input.pin, bk, rootBlobHash: reg.rootBlobHash, management: { keyId: this.userId, secret: root[3] },
				savePending: async ({ registration: r, localJournal }) => {
					await this.store.saveSecret('pin-journal', hl.encodeCbor([r.binding, r.slotId, r.commitments, r.wrappedBK, localJournal]), true);
				},
			}, publish);
			await this.finishPinChange(result, true);
		} finally {
			vault.close();
		}
	}

	async onboard(dir: DirectoryClient, input: OnboardingInput): Promise<{ recoveryCode: string | null }> {
		if (this.pins && this.store.storageMode === 'memory_only') throw new Error('STORAGE_UNAVAILABLE');
		if (input.reset && !this.staging) {
			const staged = new AccountKeys(this.origin, this.userId, this.store, this.pins, true);
			staged.preparation = this.preparation;
			this.preparation = undefined;
			try {
				return await staged.onboard(dir, input);
			} finally {
				staged.clearPreparation();
			}
		}
		let pending = await this.store.loadSecret('onboarding');
		const startedHere = !pending;
		const previous = startedHere && input.reset && this.pins ? (this.preparedChange('reset') ?? await this.vault(dir.api, dir.signal).activeSlot()) : undefined;
		if (previous) hl.requireValid(previous.complete, 'PIN_UNAVAILABLE');
		if (!pending) {
			hl.requireValid(!await this.store.loadSecret('rotation') && !await this.store.loadSecret('recovery-device'), 'HEARTLINK_CONFLICT');
			const reset = input.reset ?? false;
			const old = reset ? (this.preparedChange('reset')?.current ?? await dir.get(this.userId)).identity : undefined;
			const existing = await this.store.loadSecret(this.staging ? 'reset-registration' : 'registration');
			const draft = this.preparation?.mode === (reset ? 'reset' : 'setup') ? this.preparation.registration : undefined;
			const opId = existing && !reset ? String((hl.decodeCbor(existing) as readonly hl.Cbor[])[0]) : draft?.opId ?? crypto.randomUUID();
			pending = hl.encodeCbor([opId, reset, old?.directoryRev ?? 0, old?.securityRev ?? 0, (old?.identityGen ?? 0) + 1, old?.opaqueAccountId ?? null]);
			await this.store.saveSecret('onboarding', pending, true);
		}
		const [opId, reset, expectedDirectoryRev, expectedSecurityRev, gen, opaque] = hl.decodeCbor(pending) as [string, boolean, number, number, number, string | null];
		hl.requireValid(reset === (input.reset ?? false));
		const reg = await this.generate(opId, gen, opaque ?? undefined);
		const { ik, inboxBundle, inboxArchive, archiveSignature, deviceCert, proofOfPossession, opaqueAccountId, directorySignature } = reg;
		const discard = () => this.store.clearMatchingSecrets('onboarding', value => hl.sameCbor(value, pending!), [
			...(reset ? ['reset-identity', 'reset-registration'] : ['identity', 'registration']),
			'pin-operation', 'pin-journal', 'pending-slot:slot-' + opId,
		]);
		const request = { ik, inboxBundle, inboxArchive, archiveSignature, deviceCert, proofOfPossession, opaqueAccountId, directorySignature,
			expectedDirectoryRev, expectedSecurityRev, password: input.password, ...(input.token ? { token: input.token } : {}), reset, opId };
		// A lost HTTP response may precede or follow the server transaction.
		// Replay the same encrypted journal through the same transaction in both cases.
		const resume = !startedHere && !!this.pins && !!await this.store.loadSecret('pin-journal') && !await this.store.loadSecret('pin-operation');
		const initial = (startedHere || resume) && this.pins;
		try {
			if (initial) {
				await this.initialPin(dir, reg, input, opId, request, Number(previous?.binding?.[0] ?? 0), resume);
				await this.activate(['onboarding', 'pin-operation', 'pin-journal']);
				return { recoveryCode: null };
			}
			await dir.api('heartlink/identity/register', request, dir.signal);
		} catch (error) {
			// Preserve ambiguous network failures for exact replay. Only discard a losing
			// registration after verifying that a different key won the directory revision.
			if ((error as Error).message === 'HEARTLINK_CONFLICT') {
				const { identity, devices } = await dir.get(this.userId);
				const current = identity.ik === ik && identity.identityGen === gen;
				const activeDevice = current && devices.some(d => d.deviceId === reg.deviceId && !d.revokedAt);
				if (!activeDevice) {
					if (reset || identity.directoryRev > expectedDirectoryRev) {
						await discard();
						if (reset) await dir.account.checkDevice(dir);
					}
					throw error;
				}
				if (initial) throw error;
			} else {
				if (startedHere && (reset || initial) && (error as Error).message === 'HEARTLINK_ACCESS_DENIED') await discard();
				throw error;
			}
		}
		await this.putBlob(dir, 'root', String(gen), gen, pack(reg.rootBlob), 'root-' + opId);
		const result = await this.writeSlot(dir, input.pin, reg.rootBlobHash, gen, 'slot-' + opId);
		await this.activate(['onboarding', 'pin-operation', 'pending-slot:slot-' + opId]);
		return result;
	}

	private async latestSlot(dir: DirectoryClient, directory: Directory, active?: ReturnType<ThresholdVaultClient['activeSlot']>) {
		const objectId = String(directory.identity.identityGen);
		const [first, status] = await Promise.all([this.getBlob(dir, 'pin-slot', objectId, 1), active]);
		const binding = status?.binding;
		let page = first;
		let row = first;
		for (;;) {
			for (const item of [page, ...(page.updates ?? [])]) {
				if (item !== first) {
					hl.requireValid(item.userId === this.userId && item.kind === 'pin-slot' && item.objectId === objectId &&
						item.revision === row.revision + 1 && item.prevHash === row.headHash);
				}
				this.verifyBlob(item, directory);
				row = item;
				if (binding) {
					const candidate = (unpack(row.ciphertext) as PinSlot)[0];
					if (Array.isArray(candidate) && hl.sameCbor(candidate.slice(3), binding)) return row;
				}
			}
			if (page.more === false) break;
			try {
				page = await this.getBlob(dir, 'pin-slot', objectId, row.revision + 1);
			} catch (error) {
				// Sites without paged history signal the last revision with a missing row.
				if ((error as Error).message !== 'HEARTLINK_ACCESS_DENIED') throw error;
				break;
			}
		}
		if (binding) throw new Error('PIN_UNAVAILABLE');
		return row;
	}

	private async activate(clear: string[]) {
		let replaced = false;
		if (this.staging) {
			const prior = await this.store.loadSecret('identity');
			if (prior) {
				try {
					replaced = !hl.sameCbor((hl.decodeCbor(prior) as LocalKeys)[0][2], (await this.keys())[0][2]);
				} finally {
					prior.fill(0);
				}
			}
		}
		await this.store.activateDevice([...clear, 'retired-device'], this.staging, replaced);
	}

	private discardRotation(opId: string, expectedHead: string) {
		return this.store.clearMatchingSecrets('rotation', value => hl.sameCbor(value, hl.encodeCbor([opId, expectedHead])),
			['pin-operation', 'pin-journal', 'pending-slot:' + opId]);
	}

	private async discardRetiredRotation() {
		const pending = await this.store.loadSecret('rotation');
		if (pending) await this.discardRotation(...hl.decodeCbor(pending) as [string, string]);
	}

	private async rotationBlobs(dir: DirectoryClient, current: Directory) {
		return Promise.all([this.getBlob(dir, 'root', String(current.identity.identityGen), 1), this.latestSlot(dir, current)]);
	}

	private async fetchChange(dir: DirectoryClient, vault: ThresholdVaultClient, directory: Promise<Directory>, includeBackup: boolean) {
		const [current, { binding, complete }, blobs] = await Promise.all([
			directory, vault.activeSlot(),
			includeBackup ? directory.then(d => this.rotationBlobs(dir, d)) : undefined,
		]);
		return { current, binding, blobs, complete };
	}

	private preparedChange(mode: 'rotate' | 'reset') {
		const cached = this.preparation;
		return cached?.mode === mode && Date.now() - cached.createdAt < 25000 ? cached.change : undefined;
	}

	private expirePreparation(vault: ThresholdVaultClient, createdAt: number) {
		return globalThis.setTimeout(() => {
			if (this.preparation?.vault === vault) this.clearPreparation();
		}, Math.max(0, 25000 - (Date.now() - createdAt)));
	}

	async preparePin(dir: DirectoryClient, mode: PrepareMode) {
		const cached = this.preparation;
		const fresh = cached && Date.now() - cached.createdAt < 20000 ? cached : undefined;
		if (fresh?.mode === mode && !fresh.retry) return;
		const retry = mode === 'unlock' && fresh?.mode === mode && fresh.retry ? fresh : undefined;
		// The security page just verified the directory and all three node
		// attestations. Keep their original expiry and the server's revision checks.
		const reset = mode === 'reset' && fresh && !fresh.retry ? fresh : undefined;
		const verified = reset?.backup;
		const attested = verified?.recovery?.complete
			? { current: verified.current, binding: verified.recovery.binding, complete: true, blobs: undefined }
			: reset?.change?.complete ? reset.change : undefined;
		const vault = this.pins ? this.vault(dir.api, dir.signal, 2200) : null;
		if (retry && vault) vault.takeWarmup(retry.vault);
		this.clearPreparation();
		if (!vault) return;
		if (await this.store.loadSecret('pin-journal') || await this.store.loadSecret('recovery-device')) {
			vault.close();
			return;
		}
		// Without the optional Rust bundle, fetch the Argon2id worker chunk during the public reads.
		hl.warmPinWorker();
		const createdAt = retry?.createdAt ?? (attested ? reset?.createdAt : undefined) ?? Date.now();
		const directory = attested ? Promise.resolve(attested.current) : mode === 'rotate' || mode === 'reset' ? dir.get(this.userId) : undefined;
		const changing = attested ? Promise.resolve(attested) : directory && this.fetchChange(dir, vault, directory, mode === 'rotate');
		if (mode !== 'unlock') this.preparingRegistration = { vault, change: changing };
		const device = mode === 'reset' ? directory?.then(({ identity }) =>
			this.createRegistration(crypto.randomUUID(), identity.identityGen + 1, identity.opaqueAccountId))
			: mode === 'setup' ? this.createRegistration(crypto.randomUUID(), 1) : undefined;
		try {
			const [backup, change, draft] = await Promise.allSettled([
				mode === 'unlock' ? this.fetchRecovery(dir, vault, true, retry?.backup) : undefined,
				changing,
				// Prepare a device locally while the three handshakes are in flight.
				// Nothing is stored or published until the user submits the form.
				device,
				vault.warmup(mode === 'unlock' ? 'eval' : mode === 'setup' ? 'register' : 'replace'),
			]);
			const registration = draft.status === 'fulfilled' ? draft.value : undefined;
			if (dir.signal.aborted || change.status === 'rejected') registration?.data.fill(0);
			dir.signal.throwIfAborted();
			if (backup.status === 'rejected') throw backup.reason;
			if (change.status === 'rejected') throw change.reason;
			const expires = this.expirePreparation(vault, createdAt);
			this.preparation = { mode, createdAt, vault, expires, registration, backup: backup.value, change: change.value };
		} catch {
			vault.close();
		} finally {
			if (this.preparingRegistration?.vault === vault) this.preparingRegistration = undefined;
		}
	}

	async prepareRegistration(pin: string) {
		// Overlap the local derivation with outstanding handshakes. A replacement
		// must use the generation attested by the nodes for this account.
		const pending = this.preparingRegistration;
		if (pending) {
			try {
				const change = await pending.change;
				if (this.preparingRegistration === pending || this.preparation?.vault === pending.vault) {
					await pending.vault.prepareRegistration(pin, Number(change?.binding?.[0] ?? 0) + 1);
				}
			} finally {
				if (this.preparingRegistration !== pending && this.preparation?.vault !== pending.vault) pending.vault.close();
			}
			return;
		}
		const cached = this.preparation;
		if (!cached || cached.mode === 'unlock' || Date.now() - cached.createdAt >= 25000) return;
		await cached.vault.prepareRegistration(pin, Number(cached.change?.binding?.[0] ?? 0) + 1);
	}

	clearPreparation() {
		globalThis.clearTimeout(this.preparation?.expires);
		this.preparation?.registration?.data.fill(0);
		this.preparation?.vault.close();
		this.preparation = undefined;
	}

	private takePreparation(mode: PrepareMode, vault: ThresholdVaultClient | null) {
		const cached = this.preparation;
		this.preparation = undefined;
		if (!cached) return;
		globalThis.clearTimeout(cached.expires);
		cached.registration?.data.fill(0);
		if (cached.mode !== mode || !vault || Date.now() - cached.createdAt >= 25000) {
			cached.vault.close();
			return;
		}
		vault.takeWarmup(cached.vault);
		return cached.backup;
	}

	private async fetchRecovery(dir: DirectoryClient, vault: ThresholdVaultClient | null, usePin: boolean,
		retry?: { current: Directory; root: entities.HeartlinkVaultBlobsGetResponse; slot: entities.HeartlinkVaultBlobsGetResponse; archive: entities.HeartlinkVaultBlobsGetResponse }) {
		if (retry && vault) {
			// Reuse only the signed, encrypted backup within its original lifetime.
			// Recheck the live generation, node counters and manifest for every guess.
			const [recovery] = await Promise.all([
				vault.activeSlot(true),
				vault.readVerifiedManifestHead().catch(() => { throw new Error('PIN_UNAVAILABLE'); }),
			]);
			const binding = (unpack(retry.slot.ciphertext) as PinSlot)[0];
			if (recovery.binding && hl.sameCbor(binding.slice(3), recovery.binding)) return { ...retry, recovery };
		}
		const directory = dir.get(this.userId);
		const status = vault?.activeSlot(usePin);
		const blobs = directory.then(current => {
			const { identity } = current;
			return Promise.all([
				this.getBlob(dir, 'root', String(identity.identityGen), 1),
				this.latestSlot(dir, current, status),
				this.getBlob(dir, 'inbox-archive', identity.identityGen + '-' + identity.inboxGen, 1),
			]);
		});
		const [current, recovery, [root, slot, archive]] = await Promise.all([
			directory, status, blobs,
			usePin && vault?.readVerifiedManifestHead().catch(() => { throw new Error('PIN_UNAVAILABLE'); }),
		]);
		return { current, root, slot, archive, recovery };
	}

	async recoverDevice(dir: DirectoryClient, input: DevicePinInput): Promise<{ deviceId: string }> {
		if (!this.staging && await this.store.loadSecret('retired-device')) {
			// A crash between retiring this device and clearing its rotation must not block recovery.
			await this.discardRetiredRotation();
			const staged = new AccountKeys(this.origin, this.userId, this.store, this.pins, true);
			staged.preparation = this.preparation;
			this.preparation = undefined;
			try {
				return await staged.recoverDevice(dir, input);
			} finally {
				staged.clearPreparation();
			}
		}
		const pending = await this.store.loadSecret('recovery-device');
		let deviceId: string;
		if (!pending) {
			const vault = this.pins ? this.vault(dir.api, dir.signal, 2200) : null;
			const usePin = /^\d{6}$/.test(input.pin);
			const previous = this.preparation;
			const prepared = usePin && this.takePreparation('unlock', vault);
			const data = prepared || await this.fetchRecovery(dir, vault, usePin);
			const current = data.current;
			const { root, slot, archive, recovery } = data;
			const { identity } = current;
			this.verifyBlob(root, current);
			const rootBlob = unpack(root.ciphertext) as hl.Sealed;
			const backup = { rootBlob, inboxArchive: unpack(archive.ciphertext) as hl.Sealed, identityGen: identity.identityGen, inboxGen: identity.inboxGen, opId: crypto.randomUUID() };
			hl.requireValid(hl.hybridVerify(this.origin, 'inbox-archive', [this.userId, identity.identityGen, identity.inboxGen,
				hl.hashStructure(unpack(identity.inboxBundle)), hl.hashStructure(backup.inboxArchive)], pair(archive.writerSig), pair(identity.ik)));
			const meta = unpack(slot.ciphertext) as PinSlot | readonly ['recovery-code', string, hl.Sealed, Uint8Array];
			if (meta[0] === 'recovery-code') {
				hl.requireValid(hl.sameCbor(meta[3], hl.hashStructure(rootBlob)));
				hl.requireValid(/^[A-Za-z0-9_-]{43}$/.test(input.pin), 'RECOVERY_CODE_REQUIRED');
				await this.recoverSlot(String(meta[1]), 'recovery-code', hl.fromBase64Url(input.pin), meta[2] as hl.Sealed, backup);
				deviceId = await this.registerRecovered(dir, input, current);
			} else {
				const [binding, slotId, commitments, wrappedBK] = meta as PinSlot;
				hl.requireValid(recovery?.binding && hl.sameCbor(binding.slice(3), recovery.binding), 'PIN_UNAVAILABLE');
				hl.requireValid(/^\d{6}$/.test(input.pin), 'PIN_REQUIRED');
				hl.requireValid(vault, 'PIN_UNAVAILABLE');
				let retry: ThresholdVaultClient | undefined;
				try {
					hl.requireValid(hl.sameCbor(hl.hashStructure(backup.rootBlob), binding[5]));
					await vault.waitForRetry(dir.signal);
					deviceId = await vault.withRecoveredKey(input.pin, { binding, slotId, commitments, wrappedBK }, recovery.order, async bk => {
						await this.restore(bk, backup);
						return this.registerRecovered(dir, input, current);
					}, async () => {
						if (!prepared || !previous || this.staging || Date.now() - previous.createdAt >= 18000) return;
						// Open public channels while the failed guess settles. No evaluation is sent.
						retry = this.vault(dir.api, dir.signal, 1000);
						await Promise.all([retry.warmup('status'), retry.warmup('manifest-head')]);
					});
				} catch (error) {
					if (retry && previous && !dir.signal.aborted && error instanceof Error && error.message.startsWith('PIN_WRONG:')) {
						this.preparation = { ...previous, vault: retry, retry: true, expires: this.expirePreparation(retry, previous.createdAt) };
						retry = undefined;
					}
					throw error;
				} finally {
					retry?.close();
					vault.close();
				}
			}
		} else {
			deviceId = await this.registerRecovered(dir, input, await dir.get(this.userId));
		}
		await this.activate(['recovery-device']);
		return { deviceId };
	}

	private async registerRecovered(dir: DirectoryClient, input: DevicePinInput, current: Directory, retry = true): Promise<string> {
		const { identity } = current;
		const pending = await this.store.loadSecret('recovery-device');
		hl.requireValid(pending);
		const [opId, deviceCert, proofOfPossession] = hl.decodeCbor(pending) as [string, string, string];
		const [root, , deviceId] = await this.keys();
		const registered = current.devices.find(d => d.deviceId === deviceId);
		if (root[0] < identity.identityGen || registered?.revokedAt) {
			await this.store.clearMatchingSecrets('recovery-device', value => hl.sameCbor(value, pending), [this.staging ? 'reset-identity' : 'identity']);
			throw new Error('DEVICE_REVOKED');
		}
		hl.requireValid(root[0] === identity.identityGen && pack(root[2]) === identity.ik);
		if (registered) {
			hl.requireValid(registered.ownerCert === deviceCert && !registered.revokedAt);
		} else {
			const [, committed] = eventOf(current.kt.event);
			const next = [...committed];
			next[0] = identity.directoryRev + 1;
			next[6] = hl.T(this.origin, 'device', [...deviceRows(current), [deviceId, hl.hashStructure(unpack(deviceCert)), 'active']]);
			const directorySignature = nextDirectorySignature(this, current, 'add-full-device', next, root[3]);
			try {
				await dir.api('heartlink/devices/register', { opId, deviceCert, proofOfPossession, expectedDirectoryRev: identity.directoryRev, expectedSecurityRev: identity.securityRev,
					directorySignature, ...(input.password ? { password: input.password } : {}), ...(input.token ? { token: input.token } : {}) }, dir.signal);
			} catch (error) {
				// Another device may have registered while the PIN was being verified. Reuse this
				// encrypted registration and sign the new directory revision without another PIN attempt.
				if (retry && error instanceof Error && error.message === 'HEARTLINK_CONFLICT') return this.registerRecovered(dir, input, await dir.get(this.userId), false);
				throw error;
			}
		}
		return deviceId;
	}

	async rotate(dir: DirectoryClient, input: DevicePinInput) {
		hl.requireValid(typeof input.password === 'string' && input.password.length > 0, 'PASSWORD_REQUIRED');
		const change = this.preparedChange('rotate');
		const current = change?.current ?? await dir.get(this.userId);
		const [root] = await this.keys();
		if (root[0] !== current.identity.identityGen || pack(root[2]) !== current.identity.ik) {
			await this.checkDevice(dir);
			throw new Error('HEARTLINK_CONFLICT');
		}
		const [stored, old] = change?.blobs ?? await this.rotationBlobs(dir, current);
		this.verifyBlob(stored, current);
		const rootHash = hl.hashStructure(unpack(stored.ciphertext));
		const saved = await this.store.loadSecret('rotation');
		const [opId, expectedHead] = saved ? hl.decodeCbor(saved) as [string, string] : [crypto.randomUUID(), old.headHash];
		if (!saved) await this.store.saveSecret('rotation', hl.encodeCbor([opId, expectedHead]), true);
		const discard = () => this.discardRotation(opId, expectedHead);
		if (old.opId !== opId && old.headHash !== expectedHead) {
			// latestSlot verified this successor. Another device won the same revision.
			await discard();
			throw new Error('HEARTLINK_CONFLICT');
		}
		const prior = old.opId === opId ? await this.getBlob(dir, 'pin-slot', old.objectId, old.revision - 1) : old;
		hl.requireValid(prior.headHash === expectedHead, 'HEARTLINK_CONFLICT');
		let result;
		try {
			result = await this.writeSlot(dir, input.pin, rootHash, root[0], opId, prior, { password: input.password, token: input.token });
		} catch (error) {
			if (!saved && (error as Error).message === 'HEARTLINK_ACCESS_DENIED') await discard();
			if ((error as Error).message === 'HEARTLINK_CONFLICT') {
				if (!(await this.checkDevice(dir)).hasIdentity) throw error;
				const latest = await this.latestSlot(dir, current);
				if (latest.opId !== opId && latest.headHash !== expectedHead) await discard();
			}
			throw error;
		}
		await this.activate(['rotation', 'pin-operation', 'pending-slot:' + opId]);
		return result;
	}

	async witnesses(api: ApiTransport, signal: AbortSignal, config: Pick<FreshnessOptions, 'logId' | 'keyId' | 'directoryKey' | 'setId' | 'witnessKeys'>, proof: readonly Uint8Array[]) {
		const id = 'witness:' + config.logId;
		const previous = await this.store.transaction('readonly', tx => tx.get<WitnessPin>(id)) ?? null;
		return this.vault(api, signal).fetchWitnessedFreshness({
			...config, previous, consistency: async () => proof,
			save: (expected, next) => this.store.transaction('readwrite', async tx => {
				const current = await tx.get<WitnessPin>(id);
				if (!hl.sameCbor(current ? [current.sth, current.statements] : null, expected ? [expected.sth, expected.statements] : null)) throw new Error('HEARTLINK_CONFLICT');
				tx.put(id, next);
			}),
		});
	}
}

export interface RecoveryBackup { identityGen: number; rootBlob: hl.Sealed; inboxArchive: hl.Sealed; inboxGen: number; opId: string }

type PinSlot = readonly [PinRegistration['binding'], string, readonly Uint8Array[], hl.Sealed];
export interface DevicePinInput { pin: string; password?: string; token?: string }
export interface OnboardingInput extends DevicePinInput { password: string; reset?: boolean }

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { ThresholdVaultClient } from '@trekker-camp/heartlink-vault';
import { deviceRows, eventOf, nextDirectorySignature, pair } from './directory.js';
import type { Directory, DirectoryClient } from './directory.js';
import type { entities } from 'misskey-js';
import type { ClientConfig, FreshnessOptions, PinChange, PinRegistration, WitnessPin } from '@trekker-camp/heartlink-vault';
import type { AccountStore } from './idb-store.js';
import type { ApiTransport } from './transport.js';

type Hybrid = hl.HybridPair;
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
	constructor(readonly origin: string, readonly userId: string, readonly store: AccountStore, private pins?: VaultPins, private readonly staging = false) {}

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
		const now = Date.now();
		const body = [this.userId, root[0], deviceId, 'full', dk.publicKey, deviceKem.publicKey, now, now + 365 * 86400000, 1] as const;
		const cert = [body, hl.hybridSign(this.origin, 'device', body, root[3])] as const;
		const proof = hl.hybridSign(this.origin, 'device-possession', [this.userId, root[0], deviceId, opId, hl.hashStructure(cert)], dk.secretKey);
		return { data: hl.encodeCbor(data), device: { deviceId, deviceCert: pack(cert), proofOfPossession: pack(proof) } };
	}

	async generate(opId: string, gen = 1, existingOpaqueId?: string): Promise<Registration> {
		const previous = await this.store.loadSecret(this.staging ? 'reset-registration' : 'registration');
		if (previous) {
			const [oldId, receipt] = hl.decodeCbor(previous) as readonly [string, ReadonlyMap<string, hl.Cbor>];
			hl.requireValid(oldId === opId, 'HEARTLINK_CONFLICT');
			return Object.fromEntries(receipt) as unknown as Registration;
		}
		const bk = hl.randomBytes(32);
		const ik = hl.generateHybridSignKeyPair();
		const root: Root = [gen, hl.randomBytes(32), ik.publicKey, ik.secretKey];
		const inbox = hl.xwingKeyGen();
		const now = Date.now();
		const fields = [this.userId, gen, 1, inbox.publicKey, now, now + 30 * 86400000, 1] as const;
		const bundle = [...fields, hl.hybridSign(this.origin, 'inbox', fields, ik.secretKey)] as const;
		const archive = await hl.seal(root[1], this.origin, ['inbox-archive', this.userId, gen, 1], inbox.secretKey);
		const archiveSig = hl.hybridSign(this.origin, 'inbox-archive', [this.userId, gen, 1, hl.hashStructure(bundle), hl.hashStructure(archive)], ik.secretKey);
		const rootBlob = await hl.seal(bk, this.origin, ['root', this.userId, gen], hl.encodeCbor(root));
		const { device, data } = this.provision(bk, root, inbox.secretKey, 1, opId);
		const opaque = existingOpaqueId ? hl.fromBase64Url(existingOpaqueId) : hl.randomBytes(32);
		const devices = hl.T(this.origin, 'device', [[device.deviceId, hl.hashStructure(unpack(device.deviceCert)), 'active']]);
		const value = [1, gen, hl.hashStructure(ik.publicKey), 1, hl.hashStructure(bundle), 1, devices, hl.T(this.origin, 'grant-access', []), new hl.SparseMerkleTree(this.origin, 'kt-conv').root];
		const event = ['heartlink-directory-v1', 'register', opaque, gen, 1, new Uint8Array(48), hl.sha384(hl.domainEncode(this.origin, 'directory-value', [value]))];
		const result = { ...device, ik: pack(ik.publicKey), inboxBundle: pack(bundle), inboxArchive: pack(archive), archiveSignature: pack(archiveSig), rootBlob,
			rootBlobHash: hl.hashStructure(rootBlob), opaqueAccountId: hl.toBase64Url(opaque), directorySignature: pack(hl.hybridSign(this.origin, 'kt-event', event, ik.secretKey)) };
		await this.store.saveIdentity(data, hl.encodeCbor([opId, new Map(Object.entries(result))]), undefined, this.staging);
		return result;
	}

	private vault(api: ApiTransport, signal: AbortSignal) {
		if (!this.pins) throw new Error('VAULT_UNCONFIGURED');
		return new ThresholdVaultClient({
			...this.pins, origin: this.origin, userId: this.userId,
			ticket: async (nodeId, op) => unpack((await api<{ ticket: string }>('heartlink/vault/ticket', { nodeId, op }, signal)).ticket),
			transport: async input => {
				const req = new Request(input);
				const url = new URL(req.url);
				hl.requireValid(url.origin === this.origin && url.pathname.startsWith('/heartlink-vault/v1/nodes/'));
				return globalThis.fetch(req, { signal: AbortSignal.any([signal, req.signal]), redirect: 'error', credentials: 'omit', cache: 'no-store' });
			},
		});
	}

	async changePin(api: ApiTransport, signal: AbortSignal, pin: string, rootBlobHash: Uint8Array, expectedActiveGen: number, backup?: (r: PinRegistration) => Promise<void>) {
		const [root, bk] = await this.keys();
		if (this.store.storageMode === 'memory_only') throw new Error('STORAGE_UNAVAILABLE');
		const vault = this.vault(api, signal);
		const options = {
			pin, bk, rootBlobHash, management: { keyId: this.userId, secret: root[3] },
			savePending: async ({ registration: r, localJournal }: PinChange) => {
				await this.store.saveSecret('pin-journal', hl.encodeCbor([r.binding, r.slotId, r.commitments, r.wrappedBK, localJournal]), true);
				await backup?.(r);
			},
		};
		const registration = expectedActiveGen === 0 ? await vault.registerPin(options) : await vault.rotatePin(expectedActiveGen, options);
		return this.finishPinChange(registration);
	}

	async resumePin(api: ApiTransport, signal: AbortSignal, backup?: (r: PinRegistration) => Promise<void>) {
		const raw = await this.store.loadSecret('pin-journal');
		hl.requireValid(raw);
		const [binding, slotId, commitments, wrappedBK, localJournal] = hl.decodeCbor(raw) as PinJournal;
		const [, bk] = await this.keys();
		const registration = { binding, slotId, commitments, wrappedBK };
		await backup?.(registration);
		const result = await this.vault(api, signal).resumePinChange(bk, { registration, localJournal });
		return this.finishPinChange(result);
	}

	private async finishPinChange(registration: PinRegistration) {
		await this.store.saveSecret('last-pin-registration', hl.encodeCbor([registration.binding, registration.slotId, registration.commitments, registration.wrappedBK]));
		await this.store.transaction('readwrite', async tx => tx.remove('secret:pin-journal'));
		return registration;
	}

	async recoverPin(api: ApiTransport, signal: AbortSignal, pin: string, registration: PinRegistration, backup: RecoveryBackup) {
		hl.requireValid(hl.sameCbor(hl.hashStructure(backup.rootBlob), registration.binding[5]));
		const bk = await this.vault(api, signal).recoverWithPin(pin, registration);
		const head = await this.vault(api, signal).readVerifiedManifestHead();
		return { ...await this.restore(bk, backup), head };
	}

	private async restore(bk: Uint8Array, backup: RecoveryBackup) {
		const { identityGen, rootBlob, inboxArchive, inboxGen, opId } = backup;
		const root = hl.decodeCbor(await hl.open(bk, this.origin, ['root', this.userId, identityGen], rootBlob)) as Root;
		hl.requireValid(root[0] === identityGen);
		const inbox = await hl.open(root[1], this.origin, ['inbox-archive', this.userId, identityGen, inboxGen], inboxArchive);
		const { data, device } = this.provision(bk, root, inbox, inboxGen, opId);
		await this.store.saveIdentity(data, undefined, hl.encodeCbor([opId, device.deviceCert, device.proofOfPossession]));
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
		const row = await dir.api<entities.HeartlinkVaultBlobsGetResponse>('heartlink/vault/blobs/get', { kind, objectId, revision }, dir.signal);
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

	private async putBlob(dir: DirectoryClient, kind: string, objectId: string, keyGen: number, blob: string, opId: string,
		expectedHead = hl.toBase64Url(new Uint8Array(48)), auth?: { password?: string; token?: string }) {
		const [, , deviceId, , secret] = await this.keys();
		const providerId = this.pins?.providerId ?? 'account';
		const fields = [this.userId, kind, objectId, expectedHead, providerId, keyGen, deviceId, blob, opId];
		const signature = pack(hl.hybridSign(this.origin, 'vault-blob', fields, secret));
		const row = await dir.api<entities.HeartlinkVaultBlobsPutResponse>('heartlink/vault/blobs/put', {
			kind, objectId, expectedHead, deviceId, providerId, keyGen, blob, signature, opId,
			...(auth?.password ? { password: auth.password } : {}),
			...(auth?.token ? { token: auth.token } : {}),
		}, dir.signal);
		hl.requireValid(row.headHash === hl.toBase64Url(hl.hashStructure([fields, signature])) && row.ciphertext === blob && row.opId === opId);
		return row;
	}

	private async activeBinding(dir: DirectoryClient) {
		const nodes = ['vps', 'cf', 'vercel'] as const;
		const vault = this.vault(dir.api, dir.signal);
		const replies = await Promise.allSettled(nodes.map(async node => {
			const response = await vault.call(node, 'status', ['attest-active', 1]);
			if (response === null) return null;
			const [fields, sig] = response as readonly [readonly hl.Cbor[], Hybrid];
			hl.requireValid(hl.sameCbor(fields.slice(0, 3), [this.origin, this.userId, node]) && Number(fields[7]) <= Date.now() + 10000 && Date.now() < Number(fields[8]) && Number(fields[8]) - Number(fields[7]) <= 60000 &&
				hl.hybridVerify(this.origin, 'vault-slot-attestation', fields, sig, this.pins!.nodeKeys[node]));
			return fields.slice(3, 7);
		}));
		const active = replies.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
		hl.requireValid(active.length >= 2 && active.every(v => hl.sameCbor(v, active[0])), 'PIN_UNAVAILABLE');
		return active[0];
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
			if (resumed) {
				const [id, activeGen] = hl.decodeCbor(resumed) as [string, number];
				hl.requireValid(id === opId, 'HEARTLINK_CONFLICT');
				active = activeGen;
			} else {
				const attestation = await this.activeBinding(dir);
				active = attestation ? Number(attestation[0]) : 0;
				if (old) {
					const slot = unpack(old.ciphertext) as PinSlot | readonly ['recovery-code'];
					hl.requireValid(slot[0] === 'recovery-code' ? !attestation : attestation && hl.sameCbor(slot[0].slice(3), attestation));
				}
				await this.store.saveSecret('pin-operation', hl.encodeCbor([opId, active]), true);
			}
			if (!cached || cached[3] !== active + 1 || !hl.sameCbor(cached[5], rootHash)) {
				// Publish the wrapped BK before the nodes retire the previous PIN.
				const publish = async (r: PinRegistration) => {
					const blob = pack([r.binding, r.slotId, r.commitments, r.wrappedBK]);
					await this.putBlob(dir, 'pin-slot', objectId, revision, blob, opId, old?.headHash, auth);
				};
				if (await this.store.loadSecret('pin-journal')) await this.resumePin(dir.api, dir.signal, publish);
				else await this.changePin(dir.api, dir.signal, pin, rootHash, active, publish);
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

	async onboard(dir: DirectoryClient, input: OnboardingInput): Promise<{ recoveryCode: string | null }> {
		if (this.pins && this.store.storageMode === 'memory_only') throw new Error('STORAGE_UNAVAILABLE');
		if (input.reset && !this.staging) return new AccountKeys(this.origin, this.userId, this.store, this.pins, true).onboard(dir, input);
		let pending = await this.store.loadSecret('onboarding');
		if (!pending) {
			const reset = input.reset ?? false;
			const old = reset ? (await dir.get(this.userId)).identity : undefined;
			const existing = await this.store.loadSecret(this.staging ? 'reset-registration' : 'registration');
			const opId = existing && !reset ? String((hl.decodeCbor(existing) as readonly hl.Cbor[])[0]) : crypto.randomUUID();
			pending = hl.encodeCbor([opId, reset, old?.directoryRev ?? 0, old?.securityRev ?? 0, (old?.identityGen ?? 0) + 1, old?.opaqueAccountId ?? null]);
			await this.store.saveSecret('onboarding', pending, true);
		}
		const [opId, reset, expectedDirectoryRev, expectedSecurityRev, gen, opaque] = hl.decodeCbor(pending) as [string, boolean, number, number, number, string | null];
		hl.requireValid(reset === (input.reset ?? false));
		const reg = await this.generate(opId, gen, opaque ?? undefined);
		const { ik, inboxBundle, inboxArchive, archiveSignature, deviceCert, proofOfPossession, opaqueAccountId, directorySignature } = reg;
		await dir.api('heartlink/identity/register', { ik, inboxBundle, inboxArchive, archiveSignature, deviceCert, proofOfPossession, opaqueAccountId, directorySignature,
			expectedDirectoryRev, expectedSecurityRev, password: input.password, ...(input.token ? { token: input.token } : {}), reset, opId }, dir.signal);
		await this.putBlob(dir, 'root', String(gen), gen, pack(reg.rootBlob), 'root-' + opId);
		const result = await this.writeSlot(dir, input.pin, reg.rootBlobHash, gen, 'slot-' + opId);
		await this.activate(['onboarding', 'pin-operation', 'pending-slot:slot-' + opId]);
		return result;
	}

	private async latestSlot(dir: DirectoryClient, directory: Directory) {
		const objectId = String(directory.identity.identityGen);
		let row = await this.getBlob(dir, 'pin-slot', objectId, 1);
		this.verifyBlob(row, directory);
		for (;;) {
			let next;
			try {
				next = await this.getBlob(dir, 'pin-slot', objectId, row.revision + 1);
			} catch (error) {
				if ((error as Error).message === 'HEARTLINK_ACCESS_DENIED') return row;
				throw error;
			}
			this.verifyBlob(next, directory);
			hl.requireValid(next.prevHash === row.headHash);
			row = next;
		}
	}

	private async activate(clear: string[]) {
		await this.store.activateDevice(clear, this.staging);
	}

	async recoverDevice(dir: DirectoryClient, input: DevicePinInput) {
		const current = await dir.get(this.userId);
		const { identity } = current;
		let pending = await this.store.loadSecret('recovery-device');
		if (!pending) {
			const [root, latestSlot, archive] = await Promise.all([this.getBlob(dir, 'root', String(identity.identityGen), 1), this.latestSlot(dir, current),
				this.getBlob(dir, 'inbox-archive', identity.identityGen + '-' + identity.inboxGen, 1)]);
			this.verifyBlob(root, current);
			const rootBlob = unpack(root.ciphertext) as hl.Sealed;
			const backup = { rootBlob, inboxArchive: unpack(archive.ciphertext) as hl.Sealed, identityGen: identity.identityGen, inboxGen: identity.inboxGen, opId: crypto.randomUUID() };
			hl.requireValid(hl.hybridVerify(this.origin, 'inbox-archive', [this.userId, identity.identityGen, identity.inboxGen,
				hl.hashStructure(unpack(identity.inboxBundle)), hl.hashStructure(backup.inboxArchive)], pair(archive.writerSig), pair(identity.ik)));
			let slot = latestSlot;
			const active = this.pins && await this.activeBinding(dir);
			while (active) {
				const candidate = (unpack(slot.ciphertext) as PinSlot)[0];
				if (Array.isArray(candidate) && hl.sameCbor(candidate.slice(3), active)) break;
				hl.requireValid(slot.revision > 1, 'PIN_UNAVAILABLE');
				const previous = await this.getBlob(dir, 'pin-slot', slot.objectId, slot.revision - 1);
				this.verifyBlob(previous, current);
				hl.requireValid(slot.prevHash === previous.headHash);
				slot = previous;
			}
			const meta = unpack(slot.ciphertext) as PinSlot | readonly ['recovery-code', string, hl.Sealed, Uint8Array];
			if (meta[0] === 'recovery-code') {
				hl.requireValid(hl.sameCbor(meta[3], hl.hashStructure(rootBlob)));
				await this.recoverSlot(String(meta[1]), 'recovery-code', hl.fromBase64Url(input.pin), meta[2] as hl.Sealed, backup);
			} else {
				const [binding, slotId, commitments, wrappedBK] = meta as PinSlot;
				hl.requireValid(active && hl.sameCbor(binding.slice(3), active), 'PIN_UNAVAILABLE');
				await this.recoverPin(dir.api, dir.signal, input.pin, { binding, slotId, commitments, wrappedBK }, backup);
			}
			pending = await this.store.loadSecret('recovery-device');
		}
		hl.requireValid(pending);
		const [opId, deviceCert, proofOfPossession] = hl.decodeCbor(pending) as [string, string, string];
		const [root, , deviceId] = await this.keys();
		hl.requireValid(root[0] === identity.identityGen && pack(root[2]) === identity.ik);
		const registered = current.devices.find(d => d.deviceId === deviceId);
		if (registered) {
			hl.requireValid(registered.ownerCert === deviceCert && !registered.revokedAt);
		} else {
			const [, committed] = eventOf(current.kt.event);
			const next = [...committed];
			next[0] = identity.directoryRev + 1;
			next[6] = hl.T(this.origin, 'device', [...deviceRows(current), [deviceId, hl.hashStructure(unpack(deviceCert)), 'active']]);
			const directorySignature = nextDirectorySignature(this, current, 'add-full-device', next, root[3]);
			await dir.api('heartlink/devices/register', { opId, deviceCert, proofOfPossession, expectedDirectoryRev: identity.directoryRev, expectedSecurityRev: identity.securityRev,
				directorySignature, ...(input.password ? { password: input.password } : {}), ...(input.token ? { token: input.token } : {}) }, dir.signal);
		}
		await this.activate(['recovery-device']);
		return { deviceId };
	}

	async rotate(dir: DirectoryClient, input: DevicePinInput) {
		hl.requireValid(typeof input.password === 'string' && input.password.length > 0, 'PASSWORD_REQUIRED');
		const current = await dir.get(this.userId);
		const [root] = await this.keys();
		hl.requireValid(root[0] === current.identity.identityGen && pack(root[2]) === current.identity.ik);
		const [stored, old] = await Promise.all([this.getBlob(dir, 'root', String(root[0]), 1), this.latestSlot(dir, current)]);
		this.verifyBlob(stored, current);
		const rootHash = hl.hashStructure(unpack(stored.ciphertext));
		const saved = await this.store.loadSecret('rotation');
		const [opId, expectedHead] = saved ? hl.decodeCbor(saved) as [string, string] : [crypto.randomUUID(), old.headHash];
		if (!saved) await this.store.saveSecret('rotation', hl.encodeCbor([opId, expectedHead]), true);
		const prior = old.opId === opId ? await this.getBlob(dir, 'pin-slot', old.objectId, old.revision - 1) : old;
		hl.requireValid(prior.headHash === expectedHead, 'HEARTLINK_CONFLICT');
		const result = await this.writeSlot(dir, input.pin, rootHash, root[0], opId, prior, { password: input.password, token: input.token });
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

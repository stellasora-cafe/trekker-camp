/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { MiChatE2eeDevice } from '@/models/ChatE2eeDevice.js';
import { MiChatE2eeOneTimePreKey } from '@/models/ChatE2eeOneTimePreKey.js';
import type { ChatE2eeDevicesRepository, ChatE2eeOneTimePreKeysRepository } from '@/models/_.js';
import { HeartChainEnvelopeError, assertHeartChainEnvelope, assertOneTimePreKeys, assertPublicBundle, verifyBundleSignatures, type HeartChainEnvelope, type HeartChainPublicBundle } from '@/core/heart-chain/envelope.js';

const MAX_STORED_PREKEYS = 200;
const DEVICE_ID = 1;

export class HeartChainProtocolError extends Error {
	constructor(public readonly code: 'bad-signature' | 'replace-required' | 'link-unavailable' | 'invalid' | 'too-many' | 'no-device' | 'no-prekey') {
		super(code);
		this.name = 'HeartChainProtocolError';
	}
}

export type RegisterHeartChainDeviceInput = HeartChainPublicBundle & {
	replace?: boolean;
	deviceId?: number | null;
	deviceClass: 'companion' | 'primary';
};

@Injectable()
export class ChatE2eeService {
	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.chatE2eeDevicesRepository)
		private chatE2eeDevicesRepository: ChatE2eeDevicesRepository,

		@Inject(DI.chatE2eeOneTimePreKeysRepository)
		private chatE2eeOneTimePreKeysRepository: ChatE2eeOneTimePreKeysRepository,

		private idService: IdService,
	) {
	}

	@bindThis
	public async register(userId: string, input: RegisterHeartChainDeviceInput): Promise<{ deviceId: number; oneTimePreKeyCount: number; }> {
		if (input.deviceId != null && input.deviceId !== DEVICE_ID) throw new HeartChainProtocolError('link-unavailable');
		if (input.deviceClass !== 'companion' && input.deviceClass !== 'primary') throw new HeartChainProtocolError('invalid');
		let bundle: HeartChainPublicBundle;
		try {
			bundle = assertPublicBundle(input, { requireOneTimePreKeys: false });
		} catch (err) {
			if (err instanceof HeartChainEnvelopeError) throw new HeartChainProtocolError('invalid');
			throw err;
		}
		if (!verifyBundleSignatures(bundle)) throw new HeartChainProtocolError('bad-signature');

		const existing = await this.chatE2eeDevicesRepository.findOneBy({ userId });
		if (existing && existing.identityEd25519 !== bundle.identityEd25519 && input.replace !== true) {
			throw new HeartChainProtocolError('replace-required');
		}
		if (existing && existing.identityEd25519 !== bundle.identityEd25519 && input.replace === true) {
			await this.replaceDevice(userId, bundle, input.deviceClass);
		} else if (existing) {
			await this.chatE2eeDevicesRepository.update(existing.id, this.deviceRow(userId, bundle, input.deviceClass));
			await this.insertPreKeys(userId, DEVICE_ID, bundle.oneTimePreKeys);
		} else if (input.replace === true) {
			await this.replaceDevice(userId, bundle, input.deviceClass);
		} else {
			await this.chatE2eeDevicesRepository.insertOne({
				id: this.idService.gen(),
				...this.deviceRow(userId, bundle, input.deviceClass),
			});
			await this.insertPreKeys(userId, DEVICE_ID, bundle.oneTimePreKeys);
		}

		return {
			deviceId: DEVICE_ID,
			oneTimePreKeyCount: await this.chatE2eeOneTimePreKeysRepository.countBy({ userId, deviceId: DEVICE_ID }),
		};
	}

	@bindThis
	public async addPreKeys(userId: string, oneTimePreKeys: unknown): Promise<{ oneTimePreKeyCount: number; }> {
		const device = await this.chatE2eeDevicesRepository.findOneBy({ userId });
		if (device == null) throw new HeartChainProtocolError('no-device');
		let keys: { id: number; publicKey: string; }[];
		try {
			keys = assertOneTimePreKeys(oneTimePreKeys, 1, 100);
		} catch (err) {
			if (err instanceof HeartChainEnvelopeError) throw new HeartChainProtocolError('invalid');
			throw err;
		}
		await this.insertPreKeys(userId, device.deviceId, keys);
		return { oneTimePreKeyCount: await this.chatE2eeOneTimePreKeysRepository.countBy({ userId, deviceId: device.deviceId }) };
	}

	@bindThis
	public async mine(userId: string): Promise<{ deviceId: number; deviceClass: string; identityEd25519: string; oneTimePreKeyCount: number; } | null> {
		const device = await this.chatE2eeDevicesRepository.findOneBy({ userId });
		if (device == null) return null;
		return {
			deviceId: device.deviceId,
			deviceClass: device.deviceClass,
			identityEd25519: device.identityEd25519,
			oneTimePreKeyCount: await this.chatE2eeOneTimePreKeysRepository.countBy({ userId, deviceId: device.deviceId }),
		};
	}

	@bindThis
	public async bundles(userId: string): Promise<{
		userId: string;
		deviceId: number;
		registrationId: number;
		identityEd25519: string;
		identityX25519: string;
		identityX25519Sig: string;
		signedPreKeyId: number;
		signedPreKey: string;
		signedPreKeySig: string;
		kyberPreKeyId: number;
		kyberPublic: string;
		kyberSig: string;
		oneTimePreKeyCount: number;
	}[]> {
		const devices = await this.chatE2eeDevicesRepository.findBy({ userId });
		const result = [];
		for (const device of devices) {
			result.push({
				userId,
				deviceId: device.deviceId,
				registrationId: device.registrationId,
				identityEd25519: device.identityEd25519,
				identityX25519: device.identityX25519,
				identityX25519Sig: device.identityX25519Sig,
				signedPreKeyId: device.signedPreKeyId,
				signedPreKey: device.signedPreKey,
				signedPreKeySig: device.signedPreKeySig,
				kyberPreKeyId: device.kyberPreKeyId,
				kyberPublic: device.kyberPublic,
				kyberSig: device.kyberSig,
				oneTimePreKeyCount: await this.chatE2eeOneTimePreKeysRepository.countBy({ userId, deviceId: device.deviceId }),
			});
		}
		return result;
	}

	@bindThis
	public async claim(userId: string, deviceIds: number[]): Promise<{ deviceId: number; oneTimePreKey: { id: number; publicKey: string; } | null; }[]> {
		const unique = [...new Set(deviceIds)];
		const result = [];
		for (const deviceId of unique) {
			// TypeORM 对 DELETE / UPDATE 返回 [rows, affected]，不是行数组。
			const returned: unknown = await this.db.query(
				`WITH picked AS (
					SELECT id FROM "chat_e2ee_onetime_prekey"
					WHERE "userId" = $1 AND "deviceId" = $2
					ORDER BY id
					LIMIT 1
					FOR UPDATE SKIP LOCKED
				)
				DELETE FROM "chat_e2ee_onetime_prekey" AS otk
				USING picked
				WHERE otk.id = picked.id
				RETURNING otk."preKeyId", otk."publicKey"`,
				[userId, deviceId],
			);
			const records = Array.isArray(returned) && Array.isArray(returned[0])
				? returned[0] as { preKeyId?: number; publicKey?: string; }[]
				: returned as { preKeyId?: number; publicKey?: string; }[];
			const row = records?.[0];
			result.push({
				deviceId,
				oneTimePreKey: typeof row?.publicKey === 'string' && typeof row.preKeyId === 'number'
					? { id: row.preKeyId, publicKey: row.publicKey }
					: null,
			});
		}
		return result;
	}

	@bindThis
	public async assertDeliverable(fromUserId: string, toUserId: string, raw: unknown): Promise<HeartChainEnvelope> {
		let envelope: HeartChainEnvelope;
		try {
			envelope = assertHeartChainEnvelope(raw, fromUserId, toUserId);
		} catch (err) {
			if (err instanceof HeartChainEnvelopeError) throw new HeartChainProtocolError('invalid');
			throw err;
		}
		const sender = await this.chatE2eeDevicesRepository.findOneBy({ userId: fromUserId, deviceId: envelope.sender.deviceId });
		if (sender == null || sender.identityEd25519 !== envelope.sender.identityEd25519) throw new HeartChainProtocolError('no-device');
		for (const copy of envelope.copies) {
			const device = await this.chatE2eeDevicesRepository.findOneBy({ userId: copy.userId, deviceId: copy.deviceId });
			if (device == null) throw new HeartChainProtocolError('no-device');
			if (copy.type === 'initial' && copy.handshake && (device.signedPreKeyId !== copy.handshake.signedPreKeyId || device.kyberPreKeyId !== copy.handshake.kyberPreKeyId)) {
				throw new HeartChainProtocolError('no-prekey');
			}
		}
		return envelope;
	}

	@bindThis
	private deviceRow(userId: string, bundle: HeartChainPublicBundle, deviceClass: 'companion' | 'primary'): Omit<MiChatE2eeDevice, 'id' | 'user'> {
		return {
			userId,
			deviceId: DEVICE_ID,
			deviceClass,
			registrationId: bundle.registrationId,
			identityEd25519: bundle.identityEd25519,
			identityX25519: bundle.identityX25519,
			identityX25519Sig: bundle.identityX25519Sig,
			signedPreKeyId: bundle.signedPreKeyId,
			signedPreKey: bundle.signedPreKey,
			signedPreKeySig: bundle.signedPreKeySig,
			kyberPreKeyId: bundle.kyberPreKeyId,
			kyberPublic: bundle.kyberPublic,
			kyberSig: bundle.kyberSig,
		};
	}

	@bindThis
	private async replaceDevice(userId: string, bundle: HeartChainPublicBundle, deviceClass: 'companion' | 'primary'): Promise<void> {
		const device = {
			id: this.idService.gen(),
			...this.deviceRow(userId, bundle, deviceClass),
		};
		const keys = bundle.oneTimePreKeys.map(key => ({
			id: this.idService.gen(),
			userId,
			deviceId: DEVICE_ID,
			preKeyId: key.id,
			publicKey: key.publicKey,
		}));
		await this.db.transaction(async manager => {
			await manager.delete(MiChatE2eeOneTimePreKey, { userId });
			await manager.delete(MiChatE2eeDevice, { userId });
			await manager.insert(MiChatE2eeDevice, device);
			if (keys.length > 0) await manager.insert(MiChatE2eeOneTimePreKey, keys);
		});
	}

	@bindThis
	private async insertPreKeys(userId: string, deviceId: number, keys: { id: number; publicKey: string; }[]): Promise<void> {
		if (keys.length === 0) return;
		await this.db.transaction(async manager => {
			await manager.query(`SELECT id FROM "chat_e2ee_device" WHERE "userId" = $1 FOR UPDATE`, [userId]);
			const stored = await manager.count(MiChatE2eeOneTimePreKey, { where: { userId, deviceId } });
			if (stored + keys.length > MAX_STORED_PREKEYS) throw new HeartChainProtocolError('too-many');
			for (const key of keys) {
				await manager.query(
					`INSERT INTO "chat_e2ee_onetime_prekey" ("id", "userId", "deviceId", "preKeyId", "publicKey")
					 VALUES ($1, $2, $3, $4, $5)
					 ON CONFLICT ("userId", "deviceId", "preKeyId") DO NOTHING`,
					[this.idService.gen(), userId, deviceId, key.id, key.publicKey],
				);
			}
		});
	}
}

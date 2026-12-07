/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { hkdfSync } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const vaultPorts = { vps: 8788, cf: 8789, vercel: 8790 };
export const LOCAL_PREVIEW_SEED = '00'.repeat(32);
const roles = ['delivery', 'directory', 'vault', 'moderation'];

export function loadHeartlinkCrypto(appDir = process.env.CAMP_PREVIEW_APP_DIR) {
	return import(appDir
		? pathToFileURL(resolve(appDir, 'packages/heartlink-crypto/built/index.js')).href
		: new URL('../../packages/heartlink-crypto/built/index.js', import.meta.url).href);
}

function decodeMaster(value) {
	if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
	if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
		const decoded = Buffer.from(value, 'base64url');
		if (decoded.toString('base64url') === value) return decoded;
	}
	throw new Error('CAMP_PREVIEW_HEARTLINK_SEED must encode exactly 32 bytes as hex or base64url.');
}

export function derivePreviewHeartlink(value, crypto) {
	const master = decodeMaster(value);
	const pack = value => crypto.toBase64Url(crypto.encodeCbor(value));
	function signingKey(label) {
		const seed = Buffer.from(hkdfSync('sha256', master, 'trekker-camp/pr-preview/heartlink/v1', label, 64));
		const parts = [seed.subarray(0, 32), seed.subarray(32)];
		const { publicKey } = crypto.generateHybridSignKeyPair(...parts);
		return { raw: seed.toString('base64url'), pair: pack(parts), public: pack(publicKey) };
	}

	const backend = Object.fromEntries(roles.map(role => [role, signingKey(`backend/${role}`)]));
	const nodes = Object.fromEntries(Object.keys(vaultPorts).map(node => [node, signingKey(`vault/${node}`)]));
	const witnesses = Object.fromEntries(['cf', 'vercel'].map(node => [node, signingKey(`witness/${node}`)]));
	const pins = {
		vault: {
			profileId: 'heartlink-2of3-v1',
			providerId: 'trekker-camp-preview-v1',
			nodeKeys: Object.fromEntries(Object.entries(nodes).map(([node, key]) => [node, key.public])),
		},
		deliveryKey: backend.delivery.public,
		directoryKey: backend.directory.public,
		moderation: backend.moderation.public,
	};
	const backendEnv = {
		...Object.fromEntries(roles.map(role => [`HEARTLINK_${role.toUpperCase()}_SEED`, backend[role].raw])),
		HEARTLINK_WITNESS_SET_ID: 'preview-set-v1',
		HEARTLINK_WITNESS_CF_KEY: witnesses.cf.public,
		HEARTLINK_WITNESS_VERCEL_KEY: witnesses.vercel.public,
	};
	return { pins, backendEnv, nodes, witnesses };
}

if (import.meta.main) {
	const command = process.argv[2];
	// This fallback is used for local Docker builds only. CI always provides a random seed.
	const seed = process.env.CAMP_PREVIEW_HEARTLINK_SEED ?? LOCAL_PREVIEW_SEED;
	const { pins, backendEnv } = derivePreviewHeartlink(seed, await loadHeartlinkCrypto());
	if (command === 'env') {
		for (const [name, value] of Object.entries(backendEnv)) {
			console.log(`${name}=${value}`);
		}
	} else if (command === undefined) {
		console.log(JSON.stringify(pins));
	} else {
		throw new Error('Unknown preview Heartlink key output format.');
	}
}

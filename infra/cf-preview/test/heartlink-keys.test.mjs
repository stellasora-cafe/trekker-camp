/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { derivePreviewHeartlink, loadHeartlinkCrypto } from '../preview-heartlink-keys.mjs';

test('preview seeds are distinct and deterministic, and frontend pins pack the matching hybrid public keys', async () => {
	const crypto = await loadHeartlinkCrypto();
	const seed = Buffer.alloc(32, 37);
	const first = derivePreviewHeartlink(seed.toString('hex'), crypto);
	const { pins, backendEnv, nodes, witnesses } = first;
	assert.deepEqual(derivePreviewHeartlink(seed.toString('base64url'), crypto), first);
	assert.notEqual(derivePreviewHeartlink(Buffer.alloc(32, 38).toString('hex'), crypto).pins.deliveryKey, pins.deliveryKey);
	assert.throws(() => derivePreviewHeartlink('invalid', crypto), /32 bytes/);

	assert.deepEqual(Object.keys(pins), ['vault', 'deliveryKey', 'directoryKey', 'moderation']);
	assert.deepEqual(Object.keys(pins.vault.nodeKeys), ['vps', 'cf', 'vercel']);
	assert.equal(pins.vault.profileId, 'heartlink-2of3-v1');
	assert.equal(pins.vault.providerId, 'trekker-camp-preview-v1');
	assert.equal(backendEnv.HEARTLINK_WITNESS_SET_ID, 'preview-set-v1');

	const unpack = value => crypto.decodeCbor(crypto.fromBase64Url(value));
	const uniqueSeeds = new Set();
	function checkKey(raw, encoded) {
		const seed = crypto.fromBase64Url(raw);
		assert.equal(seed.length, 64);
		assert.equal(uniqueSeeds.has(raw), false);
		uniqueSeeds.add(raw);
		const pair = [seed.slice(0, 32), seed.slice(32)];
		const { publicKey } = crypto.generateHybridSignKeyPair(...pair);
		if (encoded) assert.deepEqual(unpack(encoded), publicKey);
		return pair;
	}
	checkKey(backendEnv.HEARTLINK_DELIVERY_SEED, pins.deliveryKey);
	checkKey(backendEnv.HEARTLINK_DIRECTORY_SEED, pins.directoryKey);
	checkKey(backendEnv.HEARTLINK_MODERATION_SEED, pins.moderation);
	checkKey(backendEnv.HEARTLINK_VAULT_SEED);
	for (const [node, key] of Object.entries(nodes)) {
		assert.deepEqual(unpack(key.pair), checkKey(key.raw, pins.vault.nodeKeys[node]));
	}
	for (const [node, key] of Object.entries(witnesses)) {
		const pin = backendEnv[`HEARTLINK_WITNESS_${node.toUpperCase()}_KEY`];
		assert.deepEqual(unpack(key.pair), checkKey(key.raw, pin));
	}
	assert.equal(uniqueSeeds.size, 9);
});

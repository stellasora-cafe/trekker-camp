/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as crypto from '/misskey/packages/heartlink-crypto/built/index.js';
import { route } from '/misskey/packages/heartlink-vault/built/index.js';
import { VpsSqliteStore } from '/misskey/packages/heartlink-vault/built/adapters/vps-sqlite.js';
import { nodeHandler, readConfig } from '/misskey/packages/heartlink-vault/built/entries/config.js';
import { derivePreviewHeartlink, LOCAL_PREVIEW_SEED, vaultPorts } from './preview-heartlink-keys.mjs';

const marker = '/run/camp-preview/ready';
const host = '127.0.0.1';
const site = new URL(process.env.CAMP_PREVIEW_URL);
const origin = site.origin;
// Heartlink allows HTTP loopback. The deployment config parser requires HTTPS,
// so the engines receive the validated origin after parsing.
crypto.domainEncode(origin, 'preview-vault', []);
site.protocol = 'https:';
const keys = derivePreviewHeartlink(process.env.CAMP_PREVIEW_HEARTLINK_SEED ?? LOCAL_PREVIEW_SEED, crypto);
const pack = value => crypto.toBase64Url(crypto.encodeCbor(value));

function backendKey(role) {
	const seed = crypto.fromBase64Url(process.env[`HEARTLINK_${role}_SEED`]);
	if (seed.length !== 64) throw new Error(`Invalid HEARTLINK_${role}_SEED.`);
	return crypto.generateHybridSignKeyPair(seed.subarray(0, 32), seed.subarray(32)).publicKey;
}

const directoryKey = backendKey('DIRECTORY');
const config = {
	...keys.pins.vault,
	origin: site.origin,
	directoryOrigin: 'http://127.0.0.1:3000',
	directoryKey: pack(directoryKey),
	directoryKeyId: crypto.toBase64Url(crypto.hashStructure(directoryKey)),
	ticketKey: pack(backendKey('VAULT')),
	logId: 'heartlink-directory-v1',
	setId: process.env.HEARTLINK_WITNESS_SET_ID,
};

const servers = [];
for (const [node, port] of Object.entries(vaultPorts)) {
	const witness = keys.witnesses[node];
	const store = new VpsSqliteStore(join('/var/lib/camp-preview/vault', `${node}.sqlite`));
	const nodeConfig = readConfig({
		VAULT_CONFIG: JSON.stringify(config),
		VAULT_NODE_SEEDS: keys.nodes[node].pair,
		VAULT_WITNESS_SEEDS: witness?.pair,
	}, node);
	nodeConfig.vault.origin = origin;
	if (nodeConfig.witness) nodeConfig.witness.origin = origin;
	const handle = nodeHandler(store, nodeConfig);
	const server = createServer(async (incoming, outgoing) => {
		try {
			const url = new URL(incoming.url ?? '/', `http://${host}:${port}`);
			if (incoming.method === 'GET' && url.pathname === '/healthz') {
				outgoing.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
					node, publicKey: keys.nodes[node].public, witnessKey: witness?.public,
				}));
				return;
			}
			if (route(url)?.node !== node) {
				outgoing.writeHead(404).end();
				return;
			}
			const headers = new Headers();
			for (const name of ['content-type', 'x-heartlink-user']) {
				const value = incoming.headers[name];
				if (typeof value === 'string') headers.set(name, value);
			}
			const response = await handle(new Request(url, {
				method: incoming.method,
				headers,
				body: incoming.method === 'POST' ? Readable.toWeb(incoming) : undefined,
				duplex: 'half',
			}));
			outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
		} catch {
			if (!outgoing.headersSent) outgoing.writeHead(400);
			outgoing.end();
		}
	});
	const sweep = setInterval(() => store.purgeExpired(), 60_000).unref();
	server.once('close', () => {
		clearInterval(sweep);
		store.close();
	});
	server.listen(port, host);
	servers.push(server);
}

const readiness = createServer((req, res) => {
	if (req.method !== 'GET' || req.url !== '/ready') {
		res.writeHead(404).end();
		return;
	}
	const ready = existsSync(marker);
	res.writeHead(ready ? 200 : 503, { 'Cache-Control': 'no-store' }).end(ready ? 'ready' : 'starting');
});
readiness.listen(3001, '0.0.0.0');
servers.push(readiness);

for (const signal of ['SIGTERM', 'SIGINT']) {
	process.once(signal, () => {
		for (const server of servers) server.close();
	});
}

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { VpsSqliteStore } from '../adapters/vps-sqlite.js';
import { VaultNodeEngine } from '../core/vault-engine.js';
import type { NodeConfig } from '../core/protocol.js';
import { readConfig } from './config.js';

export { VpsSqliteStore };

export function createVpsVaultServer(path: string, config: NodeConfig) {
	const store = new VpsSqliteStore(path);
	const engine = new VaultNodeEngine(config, store);
	const server = createServer(async (incoming, outgoing) => {
		if (incoming.url === '/healthz' && incoming.method === 'GET') {
			outgoing.writeHead(200).end('ok');
			return;
		}
		try {
			const headers = new Headers();
			for (const key of ['content-type', 'x-heartlink-user']) {
				const val = incoming.headers[key];
				if (typeof val === 'string') headers.set(key, val);
			}
			const init = {
				method: incoming.method, headers, duplex: 'half',
				body: incoming.method === 'POST' ? Readable.toWeb(incoming) as ReadableStream<Uint8Array> : undefined,
			};
			const response = await engine.fetch(new Request(new URL(incoming.url ?? '/', 'http://localhost'), init));
			outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(new Uint8Array(await response.arrayBuffer()));
		} catch {
			outgoing.writeHead(400).end();
		}
	});
	const sweep = setInterval(() => store.purgeExpired(), 60000).unref();
	server.once('close', () => {
		clearInterval(sweep);
		store.close();
	});
	return server;
}
if (import.meta.main) {
	const env = process.env;
	const { vault } = readConfig({ ...env, VAULT_CONFIG: env.VAULT_CONFIG!, VAULT_NODE_SEEDS: env.VAULT_NODE_SEEDS! }, 'vps');
	if (!env.VAULT_DB_PATH) throw new Error('VAULT_DB_PATH required');
	const server = createVpsVaultServer(env.VAULT_DB_PATH, vault);
	server.listen(Number(env.PORT ?? 8788), env.VAULT_HOST ?? '127.0.0.1');
	for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}

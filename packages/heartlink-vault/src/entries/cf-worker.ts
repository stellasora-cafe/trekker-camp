/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { decodeCbor } from '@trekker-camp/heartlink-crypto';
import { authenticateTicket, parseHello } from '../core/ticket.js';
import { DurableObjectStore } from '../adapters/cf-durable-object.js';
import type { DurableStorage } from '../adapters/cf-durable-object.js';
import { name, readBodyBytes, reply, route, vaultDecodeLimits } from '../core/protocol.js';
import { VaultNodeEngine } from '../core/vault-engine.js';
import { KtWitnessEngine } from '../core/witness-engine.js';
import { readConfig, ticketConfig } from './config.js';
import type { VaultEnv } from './config.js';

interface Namespace {
	idFromName(name: string): { toString(): string };
	get(id: { toString(): string }): { fetch(req: Request): Promise<Response> };
}
interface Env extends VaultEnv {
	VAULT_USERS: Namespace;
	KT_WITNESS: Namespace;
}
interface Context {
	storage: DurableStorage & { getAlarm(): Promise<number | null>; setAlarm(time: number): Promise<void> };
	id: { toString(): string };
}
export class HeartlinkVaultUserDO {
	private readonly engine: VaultNodeEngine;
	private readonly store: DurableObjectStore;
	constructor(private readonly ctx: Context, private readonly env: Env) {
		this.store = new DurableObjectStore(ctx.storage);
		this.engine = new VaultNodeEngine(readConfig(env, 'cf').vault, this.store);
	}
	async fetch(req: Request) {
		let user: string;
		try {
			user = name(req.headers.get('x-heartlink-user'));
		} catch {
			return reply(null, 400);
		}
		if (this.env.VAULT_USERS.idFromName(user).toString() !== this.ctx.id.toString()) return reply(null, 400);
		const result = await this.engine.fetch(req);
		if (result.ok && route(req.url)?.action === 'hello') {
			const next = this.store.nextExpiry();
			const alarm = await this.ctx.storage.getAlarm();
			if (next !== null && (alarm === null || next < alarm)) await this.ctx.storage.setAlarm(next);
		}
		return result;
	}
	async alarm() {
		const next = this.store.purgeExpired();
		if (next !== null) await this.ctx.storage.setAlarm(next);
	}
}
export class HeartlinkWitnessDO {
	private readonly engine: KtWitnessEngine;
	constructor(ctx: Context, env: Env) {
		this.engine = new KtWitnessEngine(readConfig(env, 'cf').witness!, new DurableObjectStore(ctx.storage));
	}
	fetch(req: Request) {
		return this.engine.fetch(req);
	}
}
// eslint-disable-next-line import/no-default-export
export default {
	async scheduled(_event: unknown, env: Env) {
		const witness = env.KT_WITNESS.get(env.KT_WITNESS.idFromName('directory'));
		const res = await witness.fetch(new Request('https://witness.internal/heartlink-vault/v1/nodes/cf/witness/freshness'));
		if (!res.ok) throw new Error('Witness has no verified head to renew');
	},
	async fetch(req: Request, env: Env) {
		const path = route(req.url);
		if (path?.node !== 'cf') return reply(null, 404);
		if (path.action.startsWith('witness/')) return env.KT_WITNESS.get(env.KT_WITNESS.idFromName('directory')).fetch(req);
		try {
			const user = name(req.headers.get('x-heartlink-user'));
			if (req.method !== 'POST') return reply(null, 405);
			if (path.action === 'hello') {
				const cfg = ticketConfig(env, path.node);
				const bytes = await readBodyBytes(req);
				const { ticket, op } = parseHello(cfg, user, decodeCbor(bytes, vaultDecodeLimits));
				authenticateTicket(ticket, { origin: cfg.origin, userId: user, nodeId: path.node, op }, cfg.ticketKey, Date.now());
				req = new Request(req.url, { method: 'POST', headers: req.headers, body: bytes });
			}
			return env.VAULT_USERS.get(env.VAULT_USERS.idFromName(user)).fetch(req);
		} catch {
			return reply(null, 400);
		}
	},
};

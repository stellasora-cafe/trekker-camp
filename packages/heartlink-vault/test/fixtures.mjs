/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	decodeCbor, encodeCbor, generateHybridSignKeyPair, randomBytes, sha384, toBase64Url,
} from '@trekker-camp/heartlink-crypto';
import { createVaultBlindProxyHandler, newTicketClaims, nodes, prefix, route, signVaultTicket, ThresholdVaultClient } from '../built/index.js';
import { VpsSqliteStore } from '../built/adapters/vps-sqlite.js';
import { DurableObjectStore } from '../built/adapters/cf-durable-object.js';
import { PostgresStore } from '../built/adapters/postgres.js';
import worker, { HeartlinkVaultUserDO, HeartlinkWitnessDO } from '../built/entries/cf-worker.js';
import { createVercelVaultHandler } from '../built/entries/vercel-handler.js';
import { createVpsVaultServer } from '../built/entries/vps-server.js';
import { readConfig } from '../built/entries/config.js';

// Model pg connection leases, committed visibility, and a FIFO lock per scope.
// Every SELECT/UPDATE must be inside the transaction that owns its row lock.
export class PgPool {
	values = new Map();
	locks = new Map();
	held = new Set();
	async connect() {
		let inTx = false;
		let locked;
		let unlock;
		let changes;
		const { values, locks, held } = this;
		return {
			async query(sql, args = []) {
				let rows = [];
				const [scope, bucket, key, value, expires] = args;
				const keyFor = JSON.stringify([scope, bucket, key]);
				if (sql === 'BEGIN') {
					assert.equal(inTx, false);
					inTx = true;
					changes = new Map();
				} else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
					assert.ok(inTx);
					if (sql === 'COMMIT') {
						for (const [id, entry] of changes) {
							if (entry) values.set(id, entry);
							else values.delete(id);
						}
					}
					unlock?.();
					held.delete(locked);
					inTx = false;
				} else {
					assert.ok(inTx);
					if (sql.startsWith('INSERT INTO vault_scope')) return { rows };
					if (sql.endsWith('FOR UPDATE')) {
						const wait = locks.get(scope);
						locks.set(scope, new Promise(resolve => { unlock = resolve; }));
						await wait;
						locked = scope;
						held.add(scope);
					} else if (sql.includes('WHERE scope=$1 AND expires <= $2')) {
						assert.equal(scope, locked);
						const expired = [...values].filter(([, row]) => row.expires !== null && row.expires <= args[1] && row.scope === locked);
						for (const [id] of expired.sort((a, b) => a[1].expires - b[1].expires).slice(0, 256)) changes.set(id, null);
					} else {
						assert.equal(scope, locked);
						if (sql.startsWith('SELECT value')) {
							const entry = values.get(keyFor);
							if (entry) rows = [{ value: entry.value }];
						} else if (sql.startsWith('INSERT INTO vault_record')) changes.set(keyFor, { scope, value, expires });
						else if (sql.startsWith('DELETE FROM vault_record')) changes.set(keyFor, null);
						else assert.fail(sql);
					}
				}
				return { rows };
			},
			release() { assert.equal(inTx, false); },
		};
	}
}

function namespace(Class, env, databases) {
	const instances = new Map();
	return {
		lookups: 0,
		idFromName(user) {
			this.lookups++;
			return user;
		},
		get(id) {
			if (!instances.has(id)) {
				const db = new DatabaseSync(':memory:');
				databases.push(db);
				let alarm = null;
				const storage = {
					getAlarm: async () => alarm,
					setAlarm: async time => { alarm = time; },
					sql: { exec(sql, ...args) {
						const rows = db.prepare(sql).all(...args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v));
						return { toArray: () => rows };
					} },
					transactionSync(fn) {
						db.exec('BEGIN IMMEDIATE');
						try {
							const result = fn();
							assert.ok(!(result instanceof Promise));
							db.exec('COMMIT');
							return result;
						} catch (error) {
							db.exec('ROLLBACK');
							throw error;
						}
					},
				};
				instances.set(id, { handler: new Class({ id, storage }, env), store: new DurableObjectStore(storage), db, storage });
			}
			return instances.get(id).handler;
		},
		store(id) { return instances.get(id).store; },
		instance(id) { return instances.get(id); },
	};
}

export async function setup(t, pool = new PgPool()) {
	const dir = await mkdtemp(join(tmpdir(), 'heartlink-vault-'));
	const path = join(dir, 'vault.sqlite');
	const databases = [];
	const origin = 'https://camp.example';
	const userId = 'traveler';
	const providerId = 'three-domains';
	const profileId = 'pqc1';
	const keygen = () => {
		const seeds = [randomBytes(32), randomBytes(32)];
		return { ...generateHybridSignKeyPair(...seeds), seeds };
	};
	const roots = Object.fromEntries(nodes.map(node => [node, keygen()]));
	const witness = { cf: keygen(), vercel: keygen() };
	const directory = keygen();
	const site = keygen();
	const manager = keygen();
	const dk = keygen();
	const pack = v => toBase64Url(encodeCbor(v));
	const nodeKeys = Object.fromEntries(nodes.map(n => [n, roots[n].publicKey]));
	const pub = {
		origin, providerId, profileId, ticketKey: pack(site.publicKey), logId: 'camp-log', setId: 'camp-set', directoryKeyId: 'dir1',
		directoryKey: pack(directory.publicKey), nodeKeys: Object.fromEntries(nodes.map(n => [n, pack(nodeKeys[n])])),
		authorizedKeys: { [userId]: { management: { owner: pack(manager.publicKey) }, 'full-device': { device: pack(dk.publicKey) } } },
	};
	const env = node => {
		const chunks = JSON.stringify(pub).match(/.{1,4096}/g);
		return {
			...Object.fromEntries(chunks.map((s, i) => [i ? 'VAULT_CONFIG_' + i : 'VAULT_CONFIG', s])),
			VAULT_NODE_SEEDS: pack(roots[node].seeds), VAULT_WITNESS_SEEDS: witness[node] && pack(witness[node].seeds),
		};
	};
	const cf = env('cf');
	cf.VAULT_USERS = namespace(HeartlinkVaultUserDO, cf, databases);
	cf.KT_WITNESS = namespace(HeartlinkWitnessDO, cf, databases);
	const vercel = createVercelVaultHandler(pool, env('vercel'));
	const newServer = () => createVpsVaultServer(path, readConfig(env('vps'), 'vps').vault);
	let vps = newServer();
	await new Promise(resolve => vps.listen(0, '127.0.0.1', resolve));
	let sqlite = new VpsSqliteStore(path);
	let closed = false;

	async function wipe() {
		if (closed) return;
		closed = true;
		await new Promise(resolve => vps.close(resolve));
		sqlite.close();
		sqlite = null;
		for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true });
		await rmdir(dir);
	}

	t.after(async () => {
		await wipe();
		databases.forEach(db => db.close());
	});
	const fixture = { intercept: null, capture: null, after: null };
	const upstream = { vps: 'http://127.0.0.1:' + vps.address().port, cf: 'https://worker.test', vercel: 'https://function.test' };
	const proxy = createVaultBlindProxyHandler(upstream, async req => {
		const { node, action } = route(req.url);
		const snapshot = fixture.capture ? await req.clone().arrayBuffer() : null;
		const invoke = () => node === 'vps' ? fetch(req) : node === 'cf' ? worker.fetch(req, cf) : vercel(req);
		const result = fixture.intercept ? await fixture.intercept(node, action, req, invoke) : await invoke();
		if (snapshot) fixture.capture.push({ node, action, url: req.url, headers: [...req.headers], request: Buffer.from(snapshot), response: Buffer.from(await result.clone().arrayBuffer()) });
		if (fixture.after) await fixture.after(node, action, result);
		return result;
	});
	const ticket = async (node, op) => signVaultTicket(newTicketClaims(origin, userId, op, node), site.secretKey);
	const client = new ThresholdVaultClient({ origin, userId, providerId, profileId, nodeKeys, transport: proxy, ticket });
	const journals = new Map();
	const opts = { savePending: async plan => { journals.set(plan.registration.binding[1], plan); }, pin: '008317', bk: randomBytes(32), rootBlobHash: sha384(randomBytes(64)), management: { keyId: 'owner', secret: manager.secretKey } };

	function store(node) {
		return node === 'vps' ? sqlite : node === 'cf' ? cf.VAULT_USERS.store(userId) : new PostgresStore(pool);
	}

	return Object.assign(fixture, {
		dir, origin, userId, roots, site, directory, witness, journals, opts, cf, dk, pub, nodeKeys, ticket, client, proxy, store, wipe, upstream,
		async restartVps(rebuild = false) {
			await new Promise(resolve => vps.close(resolve));
			sqlite.close();
			if (rebuild) for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true });
			vps = newServer();
			await new Promise(resolve => vps.listen(0, '127.0.0.1', resolve));
			upstream.vps = 'http://127.0.0.1:' + vps.address().port;
			sqlite = new VpsSqliteStore(path);
		},
		renewCf: () => worker.scheduled(null, cf),
		state: node => store(node).withUserTransaction(userId, tx => tx.get('slot', 'active')),
		wire: async (node, action, payload, user = userId) => proxy(new Request(origin + prefix + node + '/' + action, {
			method: 'POST', headers: { 'x-heartlink-user': user }, body: encodeCbor(payload),
		})),
		freshOpts: () => ({
			logId: pub.logId, keyId: pub.directoryKeyId, directoryKey: directory.publicKey, setId: pub.setId,
			witnessKeys: { cf: witness.cf.publicKey, vercel: witness.vercel.publicKey }, previous: null,
			consistency: async () => [], save: async () => {},
		}),
	});
}
export function advanceClock(t) {
	const real = Date.now.bind(Date);
	let offset = 0;
	t.mock.method(Date, 'now', () => real() + offset);
	return ms => { offset += ms; };
}
export function decode(buf) {
	return decodeCbor(new Uint8Array(buf));
}

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { chromium } from 'playwright';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import * as protocol from '@trekker-camp/heartlink-crypto';
import { newTicketClaims, nodes, signVaultTicket, StagedTransaction, VaultNodeEngine } from '@trekker-camp/heartlink-vault';
import type { entities } from 'misskey-js';
import type { Operation, Transaction } from '@trekker-camp/heartlink-vault';
import type { Browser, Page } from 'playwright';
import type * as Crypto from '@trekker-camp/heartlink-crypto';
import type { HeartlinkRuntime } from '../../src/utility/heartlink/runtime.js';
import type { AccountStore } from '../../src/utility/heartlink/idb-store.js';
import type { LocalSearchIndex } from '../../src/utility/heartlink/search-index.js';
import type { AgentGrant } from '../../src/utility/heartlink/agent-renewer.js';
import type { ApiTransport } from '../../src/utility/heartlink/transport.js';

type Registration = Awaited<ReturnType<import('../../src/utility/heartlink/account-keys.js').AccountKeys['generate']>>;
type PublicRegistration = Pick<Registration, 'ik' | 'opaqueAccountId' | 'inboxBundle' | 'deviceCert' | 'directorySignature'>;
const directorySite = protocol.generateHybridSignKeyPair();

function directoryFixture(reg: PublicRegistration, convId?: string): entities.HeartlinkDirectoryGetResponse {
	const h = protocol;
	const pack = (v: Crypto.Cbor) => h.toBase64Url(h.encodeCbor(v));
	const unpack = (v: string) => h.decodeCbor(h.fromBase64Url(v));
	const cert = unpack(reg.deviceCert) as readonly [readonly Crypto.Cbor[]];
	const userId = String(cert[0][0]);
	const deviceId = String(cert[0][2]);
	const opaque = h.fromBase64Url(reg.opaqueAccountId);
	const recipients = new h.SparseMerkleTree(origin, 'kt-conv');
	const rows = [[deviceId, h.hashStructure(cert), 'active']];
	const value = [1, 1, h.hashStructure(unpack(reg.ik)), 1, h.hashStructure(unpack(reg.inboxBundle)), 1, h.T(origin, 'device', rows),
		h.T(origin, 'grant-access', []), recipients.root];
	const core = ['register', opaque, 1, 1, new Uint8Array(48), h.sha384(h.domainEncode(origin, 'directory-value', [value]))];
	const row = [...core, h.hashStructure(unpack(reg.directorySignature))];
	const tree = new h.SparseMerkleTree(origin, 'kt-account');
	const key = h.smtKey(origin, 'kt-account', opaque);
	tree.set(key, value);
	const head = ['heartlink-directory-v1', 1, h.T(origin, 'kt-log', [row]), tree.root, h.toBase64Url(h.hashStructure(directorySite.publicKey))];
	const signedHead = pack([head, h.hybridSign(origin, 'kt-sth', head, directorySite.secretKey)]);
	const event = pack([row, value, unpack(reg.ik), unpack(reg.directorySignature), tree.proof(key)[3]]);
	const site = pack(directorySite.publicKey);
	return { identity: { userId, identityGen: 1, directoryRev: 1, securityRev: 1, inboxGen: 1, opaqueAccountId: reg.opaqueAccountId,
		ik: reg.ik, inboxBundle: reg.inboxBundle, status: 'active', ktRef: '0' }, devices: [{ deviceId, kind: 'full', ownerCert: reg.deviceCert, revokedAt: null }],
		kt: { signedHead, event, treeSize: 1, leafIndex: 0, accountProof: pack(tree.proof(key)), convProof: convId ? pack(recipients.proof(h.smtKey(origin, 'kt-conv', h.fromBase64Url(convId)))) : null,
			allDmsGrants: [], specificGrants: [], certificates: [], witnesses: [], inclusionProof: pack(['kt-log', 1, 0, row, []]),
			consistencyProof: pack(['kt-log', 0, 1, []]), trustMode: 'tofu' }, signedHead, genesis: event, activeInboxBundle: reg.inboxBundle,
		history: [{ event, actorSig: reg.directorySignature, leafIndex: '0', leafHash: h.toBase64Url(h.T(origin, 'kt-log', [row])), snapshot: pack([reg.ik, reg.inboxBundle, rows]) }],
		siteKeys: { delivery: site, directory: site, moderation: site, vault: site } };
}

declare global {
	interface Window {
		directoryFixture(reg: PublicRegistration, convId?: string): Promise<entities.HeartlinkDirectoryGetResponse>;
		vaultTicket(node: Crypto.NodeId, op: Operation): Promise<string>;
		enableCloudRecovery(ik: string, offline: boolean): Promise<void>;
		hlTest: {
			crypto: typeof Crypto;
			Runtime: typeof HeartlinkRuntime;
			shared: HeartlinkRuntime;
			signout: () => Promise<void>;
			Store: typeof AccountStore;
			Index: typeof LocalSearchIndex;
		};
	}
}

let browser: Browser;
let page: Page;
const assets = new Map<string, string | Uint8Array>();
const origin = 'https://heartlink.example';

// Exercise the actual Vite module Worker, structured cloning and IndexedDB locking in Chromium.
beforeAll(async () => {
	const result = await build({
		configFile: false, logLevel: 'error', worker: { format: 'es' },
		plugins: [{
			name: 'heartlink-runtime-test',
			resolveId(id) {
				if (id.startsWith('@/utility/heartlink/')) return this.resolve('/src/utility/heartlink/' + id.split('/').at(-1)!.replace('.js', '.ts'));
				if (id.startsWith('@/') || id === '@@/js/config.js' || id === 'heartlink-test') return '\0' + id;
				return null;
			},
			load(id) {
				if (id === '\0@/utility/misskey-api.js') return 'export function misskeyApi() { throw new Error("Unexpected unmocked transport"); }';
				if (id === '\0@/i.js') return 'export const $i = { id: "private", token: "fixture" };';
				if (id === '\0@/store.js') return 'export const store = { s: { enablePreferencesAutoCloudBackup: false } };';
				if (id === '\0@@/js/config.js') return 'export const apiUrl = "/api";';
				const stubs: Record<string, string> = { '@/preferences/utility.js': 'cloudBackup', '@/os.js': 'waiting', '@/utility/unison-reload.js': 'unisonReload',
					'@/utility/idb-proxy.js': 'clear', '@/utility/encode-push-subscription-key.js': 'encodePushSubscriptionKey' };
				if (stubs[id.slice(1)]) return 'export async function ' + stubs[id.slice(1)] + '() {}';
				if (id === '\0heartlink-test') return [
					'import * as crypto from "@trekker-camp/heartlink-crypto";',
					'import { HeartlinkRuntime as Runtime, heartlinkRuntime as shared } from "/src/utility/heartlink/runtime.ts";',
					'import { AccountStore as Store } from "/src/utility/heartlink/idb-store.ts";',
					'import { LocalSearchIndex as Index } from "/src/utility/heartlink/search-index.ts";',
					'import { signout } from "/src/signout.ts";',
					'window.hlTest = { crypto, Runtime, shared, signout, Store, Index };',
				].join('\n');
				return null;
			},
		}],
		build: { write: false, minify: false, target: 'es2022', rolldownOptions: { input: 'heartlink-test', output: { entryFileNames: 'suite.js' } } },
	});
	for (const bundle of Array.isArray(result) ? result : [result]) {
		if (!('output' in bundle)) throw new Error('Expected an in-memory Vite bundle');
		for (const part of bundle.output) assets.set('/' + part.fileName, part.type === 'asset' ? part.source : part.code);
	}
	browser = await chromium.launch();
}, 60000);

beforeEach(async () => {
	page = await browser.newPage();
	await page.context().route('**/*', route => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<script type="module" src="/suite.js"></script>' });
		const asset = assets.get(path);
		return asset ? route.fulfill({ contentType: 'text/javascript', body: typeof asset === 'string' ? asset : Buffer.from(asset) }) : route.abort();
	});
	await page.exposeFunction('directoryFixture', directoryFixture);
	await page.goto(origin);
	await page.waitForFunction(() => !!window.hlTest);
});
afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

test('recovery code and WebAuthn PRF slots restore the same identity with new device keys', async () => {
	const result = await page.evaluate(async () => {
		const { Runtime, crypto: h } = window.hlTest;
		const runtime = new Runtime();
		await runtime.unlock('alice');
		const account = await runtime.call('generateIdentity', ['initial']);
		const replay = await runtime.call('generateIdentity', ['initial']);
		const prf = h.randomBytes(32);
		const codeSlot = await runtime.call('wrapRecoverySlot', ['code', 'recovery-code']);
		const prfSlot = await runtime.call('wrapRecoverySlot', ['key', 'webauthn-prf', prf]);
		const backup = { identityGen: 1, rootBlob: account.rootBlob, inboxGen: 1, inboxArchive: h.decodeCbor(h.fromBase64Url(account.inboxArchive)) as Crypto.Sealed, opId: 'recovered' };
		const codes = new Set([account.deviceId]);
		const identity = h.decodeCbor(h.fromBase64Url(account.ik)) as Crypto.HybridPair;
		for (const slot of [
			['code', 'recovery-code', h.fromBase64Url(codeSlot.recoveryCode!), codeSlot.slot],
			['key', 'webauthn-prf', prf, prfSlot.slot],
		] as const) {
			await runtime.lockAndWipeForSignout('alice');
			await runtime.unlock('alice');
			const recovered = await runtime.call('recoverSlot', [...slot, backup]);
			const [body, sig] = h.decodeCbor(h.fromBase64Url(recovered.deviceCert)) as readonly [Crypto.Cbor, Crypto.HybridPair];
			if (!h.hybridVerify(location.origin, 'device', body, sig, identity)) throw new Error('Wrong recovered identity');
			codes.add(recovered.deviceId);
		}
		runtime.lock();
		return { size: codes.size, backedUp: replay.deviceCert === account.deviceCert, leaked: prfSlot.recoveryCode };
	});
	expect(result).toEqual({ size: 3, backedUp: true, leaked: null });
});

async function vaultNetwork() {
	const site = protocol.generateHybridSignKeyPair();
	const pairs = { vps: protocol.generateHybridSignKeyPair(), cf: protocol.generateHybridSignKeyPair(), vercel: protocol.generateHybridSignKeyPair() };
	const keys = { vps: pairs.vps.publicKey, cf: pairs.cf.publicKey, vercel: pairs.vercel.publicKey };
	const packed = (value: Crypto.Cbor) => protocol.toBase64Url(protocol.encodeCbor(value));
	let management: Crypto.HybridPair | null = null;
	let offline = false;
	const engines = new Map<Crypto.NodeId, VaultNodeEngine>();
	const visited = new Set<string>();
	for (const nodeId of nodes) {
		const rows = new Map<string, Crypto.Cbor>();
		const transaction = async <T>(fn: (tx: Transaction) => Promise<T>) => {
			const tx = new StagedTransaction(async (bucket, key) => rows.get(bucket + '/' + key) ?? null);
			const value = await fn(tx);
			for (const write of tx.writes.values()) {
				const id = write.bucket + '/' + write.key;
				if (write.value === null) rows.delete(id);
				else rows.set(id, structuredClone(write.value));
			}
			return value;
		};
		engines.set(nodeId, new VaultNodeEngine({ origin, nodeId, providerId: 'test', profileId: 'v1', nodeSecret: pairs[nodeId].secretKey, nodeKeys: keys, ticketKey: site.publicKey,
			authorizedKey: async (user, role) => user === 'alice' && role === 'management' ? management : null,
		}, { withUserTransaction: (_user, fn) => transaction(fn), withWitnessTransaction: transaction }));
	}
	await page.exposeFunction('vaultTicket', async (node: Crypto.NodeId, op: Operation) => packed(signVaultTicket(newTicketClaims(origin, 'alice', op, node), site.secretKey)));
	await page.exposeFunction('enableCloudRecovery', async (ik: string, down: boolean) => {
		management = protocol.decodeCbor(protocol.fromBase64Url(ik)) as Crypto.HybridPair;
		offline = down;
	});
	await page.context().route(origin + '/heartlink-vault/v1/nodes/**', async route => {
		const req = route.request();
		const node = new URL(req.url()).pathname.split('/')[4] as Crypto.NodeId;
		visited.add(node);
		if (offline && node === 'vps') return route.fulfill({ status: 503 });
		const body = req.postDataBuffer();
		const result = await engines.get(node)!.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: body ? Uint8Array.from(body) : undefined }));
		return route.fulfill({ status: result.status, contentType: 'application/cbor', body: Buffer.from(await result.arrayBuffer()) });
	});
	return { visited, roots: { vps: packed(keys.vps), cf: packed(keys.cf), vercel: packed(keys.vercel) } };
}

test('interrupted PIN setup reopens in setup mode and retries the same registration', async () => {
	const result = await page.evaluate(async () => {
		const { Runtime } = window.hlTest;
		const attempts: unknown[] = [];
		const offline: ApiTransport = async (endpoint, data) => {
			if (endpoint === 'heartlink/identity/register') attempts.push(data.opId);
			throw new Error('offline');
		};
		const runtime = new Runtime(offline);
		const setup = () => runtime.call('completeOnboardingWithPin', [{ password: 'fixture', pin: '004281' }]);
		await runtime.unlock('alice');
		await setup().catch(() => {});
		runtime.lock();
		await runtime.unlock('alice');
		const { status, hasPendingOnboarding } = runtime.state;
		await setup().catch(() => {});
		runtime.lock();
		return { status, hasPendingOnboarding, attempts };
	});
	expect(result.status).toBe('setup');
	expect(result.hasPendingOnboarding).toBe(true);
	expect(result.attempts).toHaveLength(2);
	expect(result.attempts[0]).toEqual(expect.any(String));
	expect(result.attempts[1]).toBe(result.attempts[0]);
});

test('preflight stores no secrets and an interrupted registration reuses the signed batch on new channels', async () => {
	const { roots } = await vaultNetwork();
	const result = await page.evaluate(async roots => {
		const { Runtime, Store, crypto: h } = window.hlTest;
		const unpack = (s: string) => h.decodeCbor(h.fromBase64Url(s));
		const nodeKeys = Object.fromEntries(Object.entries(roots).map(([k, v]) => [k, unpack(v)])) as Record<Crypto.NodeId, Crypto.HybridPair>;
		const batches: { opId: string; identity: string; payload: string; sessions: string }[] = [];
		const api: ApiTransport = async <T>(endpoint: string, p: Record<string, unknown>) => {
			if (endpoint === 'heartlink/vault/ticket') return { ticket: await window.vaultTicket(p.nodeId as Crypto.NodeId, p.op as Operation) } as T;
			if (endpoint === 'heartlink/identity/register') {
				const fields = unpack(String(p.initialVault)) as Crypto.Cbor[];
				batches.push({ opId: String(p.opId), identity: String(p.ik), payload: h.toBase64Url(h.hashStructure(fields.slice(0, 8))), sessions: h.toBase64Url(h.hashStructure(fields[8])) });
			}
			throw new Error('NETWORK_ERROR');
		};
		const runtime = new Runtime(api, { vault: { nodeKeys, providerId: 'test', profileId: 'v1' } });
		await runtime.unlock('alice');
		await runtime.call('preparePin', ['setup']);
		await runtime.call('prepareRegistration', ['098123']);
		const store = await Store.open(location.origin, 'alice');
		const before = await Promise.all(['identity', 'registration', 'onboarding', 'pin-journal'].map(k => store.loadSecret(k)));
		store.close();
		const empty = before.every(value => value === undefined || value === null) && batches.length === 0;
		await runtime.call('clearPinPreparation', []);
		await runtime.call('preparePin', ['setup']);
		await runtime.call('prepareRegistration', ['002781']);
		await runtime.completeOnboardingWithPin({ password: 'fixture', pin: '002781' }).catch(() => {});
		runtime.lock();
		await runtime.unlock('alice');
		const prepared = runtime.state.pinPrepared;
		await runtime.completeOnboardingWithPin({ password: 'fixture', pin: '' }).catch(() => {});
		runtime.lock();
		return { empty, prepared, count: batches.length, replayed: batches.length === 2 && batches[0].opId === batches[1].opId &&
			batches[0].identity === batches[1].identity && batches[0].payload === batches[1].payload && batches[0].sessions !== batches[1].sessions };
	}, roots);
	expect(result).toEqual({ empty: true, prepared: true, count: 2, replayed: true });
}, 60000);

test('a competing first registration switches to unlock after verifying the winning identity', async () => {
	const result = await page.evaluate(async () => {
		const { Runtime, Store } = window.hlTest;
		const first = new Runtime();
		await first.unlock('alice');
		const directory = await window.directoryFixture(await first.call('generateIdentity', ['winner']));
		await first.lockAndWipeForSignout('alice');
		const runtime = new Runtime(async <T>(endpoint: string) => {
			if (endpoint === 'heartlink/identity/register') throw new Error('HEARTLINK_CONFLICT');
			if (endpoint === 'heartlink/directory/get') return directory as T;
			throw new Error('Unexpected request');
		});
		await runtime.unlock('alice');
		const code = await runtime.completeOnboardingWithPin({ password: 'fixture', pin: '004281' }).catch((e: Error) => e.message);
		const mode = await runtime.accessMode('alice');
		const store = await Store.open(location.origin, 'alice');
		const staged = await Promise.all(['identity', 'registration', 'onboarding'].map(k => store.loadSecret(k)));
		store.close();
		runtime.lock();
		return { code, mode, discarded: staged.every(value => !value) };
	});
	expect(result).toEqual({ code: 'HEARTLINK_CONFLICT', mode: 'unlock', discarded: true });
});

test('a suspended PIN change cannot stand in for recovery after another device resets the identity', async () => {
	const result = await page.evaluate(async () => {
		const { crypto: h, Runtime, Store } = window.hlTest;
		const initial = new Runtime();
		await initial.unlock('alice');
		const replacement = await window.directoryFixture(await initial.call('generateIdentity', ['new']));
		await initial.lockAndWipeForSignout('alice');
		await initial.unlock('alice');
		await initial.call('generateIdentity', ['old']);
		initial.lock();
		const store = await Store.open(location.origin, 'alice');
		await store.saveSecret('active-device', Uint8Array.of(1));
		await store.saveSecret('rotation', h.encodeCbor(['change', 'previous']));
		const receipts = ['pin-operation', 'pin-journal', 'pending-slot:change'];
		for (const id of receipts) await store.saveSecret(id, Uint8Array.of(1));
		const offline = new Runtime();
		await offline.unlock('alice');
		const before = [offline.state.pendingAction, offline.state.pinPrepared];
		offline.lock();
		const runtime = new Runtime(async <T>(endpoint: string) => {
			if (endpoint === 'heartlink/devices/list') return replacement.devices as T;
			if (endpoint === 'heartlink/directory/get') return replacement as T;
			throw new Error('Unexpected request');
		});
		await runtime.unlock('alice');
		const after = [runtime.state.pendingAction, runtime.state.pinPrepared];
		const cleared = (await Promise.all(['rotation', ...receipts].map(id => store.loadSecret(id)))).every(item => !item);
		await store.saveSecret('pin-journal', Uint8Array.of(1));
		const staleJournal = (await runtime.call('localState', [])).pinPrepared;
		await store.saveSecret('recovery-device', Uint8Array.of(1));
		const canResume = (await runtime.call('localState', [])).pinPrepared;
		runtime.lock();
		store.close();
		return { before, after, cleared, staleJournal, canResume };
	});
	expect(result).toEqual({ before: ['rotate', true], after: ['unlock', false], cleared: true, staleJournal: false, canResume: true });
});

test('clears only the draft that was sent and keeps edits made in another tab', async () => {
	const result = await page.evaluate(async () => {
		const { Store } = window.hlTest;
		const a = await Store.open(location.origin, 'alice');
		const b = await Store.open(location.origin, 'alice');
		const message = { text: 'draft', fileId: 'one' };
		const changed = { ...message, fileId: 'two' };
		await a.saveDraft('dm', message);
		await b.saveDraft('dm', changed);
		await a.clearDraft('dm', message);
		const saved = await b.loadDraft('dm');
		await b.clearDraft('dm', changed);
		const cleared = !await a.loadDraft('dm');
		a.close();
		b.close();
		return { saved, cleared };
	});
	expect(result).toEqual({ saved: { text: 'draft', fileId: 'two' }, cleared: true });
});

test('registers and rotates a PIN through the blind proxy, then recovers a fresh device with two live nodes', async () => {
	const { visited, roots } = await vaultNetwork();
	const result = await page.evaluate(async roots => {
		const { crypto: h, Runtime } = window.hlTest;
		const nodeKeys = Object.fromEntries(Object.entries(roots).map(([k, v]) => [k, h.decodeCbor(h.fromBase64Url(v))])) as Record<Crypto.NodeId, Crypto.HybridPair>;
		const pins = { vault: { providerId: 'test', profileId: 'v1', nodeKeys } };
		const api: ApiTransport = async <T>(endpoint: string, data: Record<string, unknown>) => {
			if (endpoint !== 'heartlink/vault/ticket') throw new Error('Unexpected endpoint');
			return { ticket: await window.vaultTicket(data.nodeId as Crypto.NodeId, data.op as Operation) } as T;
		};
		const runtime = new Runtime(api, pins);
		await runtime.unlock('alice');
		const account = await runtime.call('generateIdentity', ['first']);
		await window.enableCloudRecovery(account.ik, false);
		await runtime.call('registerOrRotatePin', ['003421', account.rootBlobHash, 0]);
		const registration = await runtime.call('registerOrRotatePin', ['004321', account.rootBlobHash, 1]);
		await runtime.lockAndWipeForSignout('alice');
		await window.enableCloudRecovery(account.ik, true);
		await runtime.unlock('alice');
		const backup = { identityGen: 1, rootBlob: account.rootBlob, inboxGen: 1, inboxArchive: h.decodeCbor(h.fromBase64Url(account.inboxArchive)) as Crypto.Sealed, opId: 'new' };
		const recovered = await runtime.call('recoverPin', ['004321', registration, backup]);
		const [body, sig] = h.decodeCbor(h.fromBase64Url(recovered.deviceCert)) as readonly [Crypto.Cbor, Crypto.HybridPair];
		const ik = h.decodeCbor(h.fromBase64Url(account.ik)) as Crypto.HybridPair;
		runtime.lock();
		return { valid: h.hybridVerify(location.origin, 'device', body, sig, ik), fresh: account.deviceId !== recovered.deviceId, generation: registration.binding[3] };
	}, roots);
	expect(result).toEqual({ valid: true, fresh: true, generation: 2 });
	expect(visited.size).toBe(3);
}, 120000);

test('storage failures switch to an ephemeral session and never persist a draft outside IndexedDB', async () => {
	const result = await page.evaluate(async () => {
		const original = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (value, key) {
			if (value instanceof CryptoKey) throw new DOMException('cannot clone key', 'DataCloneError');
			return original.call(this, value, key);
		};
		const store = await window.hlTest.Store.open(location.origin, 'private');
		await store.saveDraft('id', 'private-canary');
		const draft = await store.loadDraft('id');
		store.close();
		IDBObjectStore.prototype.put = original;
		const persistent = await window.hlTest.Store.open(location.origin, 'private');
		const missing = await persistent.loadDraft('id');
		persistent.close();
		return { mode: store.storageMode, draft, missing, legacy: localStorage.length };
	});
	expect(result).toEqual({ mode: 'memory_only', draft: 'private-canary', missing: undefined, legacy: 0 });
});

test('streams independent original and thumbnail attachments, checks both hashes, cancels and revokes blob URLs', async () => {
	await page.context().route(origin + '/drive-source', route => route.fulfill({ contentType: 'application/octet-stream', body: 'private Drive bytes' }));
	const result = await page.evaluate(async () => {
		const { Runtime, crypto: h } = window.hlTest;
		const files = new Map<string, { bytes: number; frames: string[]; manifest?: string }>();
		let corrupt = false;
		const api: ApiTransport = async <T>(endpoint: string, data: Record<string, unknown>) => {
			if (endpoint === 'drive/files/show') return { url: '/drive-source', size: 19, type: 'application/octet-stream' } as T;
			const id = String(data.blobId);
			if (endpoint.endsWith('/begin')) {
				files.set(id, { bytes: Number(data.expectedBytes), frames: [] });
				return {} as T;
			}
			const file = files.get(id)!;
			if (endpoint.endsWith('/put-part')) {
				if (typeof data.ciphertext !== 'string') throw new Error('Expected JSON transport frame');
				file.frames[Number(data.index)] = data.ciphertext;
				return {} as T;
			}
			if (endpoint.endsWith('/finish')) {
				file.manifest = String(data.manifest);
				const manifest = h.decodeCbor(h.fromBase64Url(file.manifest));
				if (file.frames.reduce((n, frame) => n + h.fromBase64Url(frame).length, 0) !== file.bytes) throw new Error('Wrong quota reservation');
				return { cipherManifestHash: h.toBase64Url(h.hashStructure(manifest)) } as T;
			}
			return { ciphertext: corrupt ? file.frames[0] : file.frames[Number(data.index)], manifest: file.manifest } as T;
		};
		const runtime = new Runtime(api);
		await runtime.unlock('attachment-user');
		const input = new Uint8Array(256 * 1024 + 17).fill(42);
		const { original } = await runtime.call('uploadAttachment', ['conv', new Blob([input])]);
		const url = await runtime.attachmentUrl('conv', original);
		const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
		runtime.releaseConversation('conv');
		const revoked = await fetch(url).then(() => false, () => true);
		const changedHash = { ...original, fileHash: new Uint8Array(48) };
		const invalid = await runtime.attachmentUrl('conv', changedHash).then(() => false, () => true);
		corrupt = true;
		const swapped = await runtime.attachmentUrl('conv', original).then(() => false, () => true);
		const canvas = new OffscreenCanvas(8, 8);
		canvas.getContext('2d')!.fillRect(0, 0, 8, 8);
		const image = await runtime.call('uploadAttachment', ['conv', await canvas.convertToBlob()]);
		corrupt = false;
		const copied = await runtime.call('copyDriveAttachment', ['conv', 'old-drive-id']);
		const copiedUrl = await runtime.attachmentUrl('conv', copied.original);
		const copiedBody = await (await fetch(copiedUrl)).text();
		const controller = new AbortController();
		controller.abort();
		const aborted = await runtime.call('uploadAttachment', ['conv', new Blob([input])], { signal: controller.signal }).then(() => '', (e: Error) => e.message);
		await runtime.lockAndWipeForSignout('attachment-user');
		const signedOut = await fetch(copiedUrl).then(() => false, () => true);
		return { match: bytes.length === input.length && bytes.every(x => x === 42), revoked, invalid, swapped, aborted, hash: image.blurHash, copiedBody, signedOut,
			separate: !!image.thumbnail && !h.sameCbor(image.original.capability, image.thumbnail.capability), parts: original.manifest[3] };
	});
	expect(result).toMatchObject({ match: true, revoked: true, invalid: true, swapped: true, aborted: 'ABORTED', separate: true, parts: 2, copiedBody: 'private Drive bytes', signedOut: true });
	expect(result.hash).toHaveLength(6);
});

test('non-exportable persisted LWK isolates accounts, reserves counters across connections and expires deletion evidence', async () => {
	const result = await page.evaluate(async () => {
		const { Store } = window.hlTest;
		const a = await Store.open(location.origin, 'alice');
		const b = await Store.open(location.origin, 'alice');
		const other = await Store.open(location.origin, 'bob');
		await a.saveDraft('dm', { text: '秘密' });
		const reopenedDraft = await b.loadDraft('dm');
		const unrelated = await other.loadDraft('dm');
		const allocated = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? a : b).reserveSenderCounter('conv', 1, 'desk')));
		const evidence = { wire: 'wire', stampBody: 'stamp', serverStamp: 'signature' };
		await a.cacheDeleted('id', evidence);
		const off = await a.readEvidence('id');
		await a.setEvidenceCacheEnabled(true);
		const clock = Date.now;
		const start = clock();
		Date.now = () => start;
		await a.cacheDeleted('id', evidence);
		Date.now = () => start + 72 * 3600000 - 1;
		const live = await b.readEvidence('id');
		Date.now = () => start + 72 * 3600000;
		const expired = await b.readEvidence('id');
		await a.cacheDeleted('second', evidence);
		await b.setEvidenceCacheEnabled(false);
		const wiped = await a.readEvidence('second');
		Date.now = clock;
		const key = await a.transaction('readonly', tx => tx.get<CryptoKey>('lwk'));
		const stopped = a.storageMode;
		a.close();
		b.close();
		other.close();
		return { stopped, exportable: key?.extractable, reopenedDraft, unrelated, off, live, expired, wiped,
			unique: new Set(allocated.map(r => r.clientMsgId.toString())).size,
			counters: allocated.map(r => Number(r.n)).sort((x, y) => x - y) };
	});
	expect(result).toEqual({ stopped: 'indexeddb', exportable: false, reopenedDraft: { text: '秘密' }, unrelated: undefined,
		off: undefined, live: { wire: 'wire', stampBody: 'stamp', serverStamp: 'signature' }, expired: undefined, wiped: undefined,
		unique: 24, counters: Array.from({ length: 24 }, (_, i) => i) });
});

test('encrypted CJK and Latin index verifies substrings, tombstones and offline prune boundaries', async () => {
	const result = await page.evaluate(async () => {
		const store = await window.hlTest.Store.open(location.origin, 'alice');
		const index = await window.hlTest.Index.open(store);
		const docs = ['星塔  ＨｅａｒｔLink 秘密', '星图与塔', '星塔 心链'];
		for (const [i, text] of docs.entries()) await index.add('conv', { messageId: String(i), seq: String(i + 1), text });
		await index.add('conv', { messageId: '0', seq: '1', text: docs[0] });
		const hits = async (q: string) => (await index.search('conv', q)).map(d => d.messageId);
		const cjk = await hits('星塔');
		const latin = await hits('artLIN');
		const cross = await hits('link 秘');
		await index.setProgress('conv', { indexedThroughSeq: '1', isIndexingOlder: true });
		const raw = await store.transaction('readonly', async tx => {
			const keys = await tx.keys('');
			return Promise.all(keys.map(async key => [key, JSON.stringify(await tx.get(key), (_k, v) => v instanceof ArrayBuffer ? new TextDecoder().decode(v) : v)]));
		});
		await index.tombstone('conv', '2');
		await index.add('conv', { messageId: '2', seq: '3', text: docs[2] });
		await index.setProgress('conv', { indexedThroughSeq: '1', isIndexingOlder: true });
		await index.pruneThrough('conv', '1');
		await index.add('conv', { messageId: '0', seq: '1', text: docs[0] });
		return { cjk, latin, cross, raw: JSON.stringify(raw), after: await hits('星塔'), progress: await index.progress('conv') };
	});
	expect(result.cjk).toEqual(['2', '0']);
	expect(result.latin).toEqual(['0']);
	expect(result.cross).toEqual(['0']);
	expect(result.raw).not.toMatch(/星塔|秘密|heartlink|心链|indexedThroughSeq|isIndexingOlder/i);
	expect(result.after).toEqual([]);
	expect(result.progress).toEqual({ indexedThroughSeq: '1', isIndexingOlder: false });
});

test('module workers exchange a signed DM, verify its delivery and selectively open and seal it', async () => {
	const result = await page.evaluate(async () => {
		const { crypto: h, Runtime } = window.hlTest;
		const { origin } = location;
		const site = h.generateHybridSignKeyPair();
		const moderation = h.generateHybridSignKeyPair();
		const caseKey = h.xwingKeyGen();
		const pack = (v: Crypto.Cbor) => h.toBase64Url(h.encodeCbor(v));
		const unpack = (s: string) => h.decodeCbor(h.fromBase64Url(s));
		let params: Record<string, unknown> = {};
		let firstWire: unknown;
		let forgeReceipt = false;
		const api: ApiTransport = async <T>(_endpoint: string, data: Record<string, unknown>) => {
			params = data;
			if (!firstWire) {
				firstWire = data.wire;
				throw new Error('NETWORK_ERROR');
			}
			const wire = unpack(data.wire as string) as Crypto.MessageWire;
			const hdr = wire[0];
			const auth = new Uint8Array(48);
			const body: Crypto.StampBody = [origin, hdr[2], hdr[7] === 'alice' ? 'm1' : 'm2', hdr[7] === 'alice' ? 1 : 2, hdr[5], null, hdr[7], hdr[8], Date.now(),
				h.computeCiphertextHash(origin, wire), wire[3], h.computeWireHash(wire), hdr[4], [['bob', 1], ['alice', 1]], auth, new Uint8Array(48), 'site'];
			const stamp = h.signDeliveryStamp(origin, body, wire, site.secretKey);
			return { id: body[2], convId: h.toBase64Url(hdr[2]), convSeq: String(body[3]), wire: data.wire, stampBody: pack(body), serverStamp: pack(forgeReceipt ? moderation.publicKey : stamp[1]) } as T;
		};
		const alice = new Runtime(api, { moderation: moderation.publicKey, deliveryKey: site.publicKey });
		const bob = new Runtime(api, { moderation: moderation.publicKey, deliveryKey: site.publicKey });
		await Promise.all([alice.unlock('alice'), bob.unlock('bob')]);
		const [a, b] = await Promise.all([alice.call('generateIdentity', ['op-a']), bob.call('generateIdentity', ['op-b'])]);
		const recipients = [a, b].map((v, i) => ({ kind: 'account' as const, id: i ? 'bob' : 'alice', gen: 1, publicKey: (unpack(v.inboxBundle) as Crypto.Cbor[])[3] as Uint8Array }));
		const setup = { convId: h.computeDmConvId(origin, 'alice', 'bob'), epoch: 1, parent: new Uint8Array(48), rosterRev: 1, reason: 'genesis',
			directoryRev: [['bob', 1], ['alice', 1]] as const, rosterHash: new Uint8Array(48), accessHash: new Uint8Array(48), operationProofHash: new Uint8Array(48), recipients };
		const current = await alice.call('createEpoch', [setup]);
		const cert = unpack(a.deviceCert) as readonly [readonly Crypto.Cbor[], Crypto.HybridPair];
		const device = cert[0][4] as Crypto.HybridPair;
		await bob.call('acceptEpoch', [current.commit, current.rows, current.envelopes[1].envelope, device]);
		const requestId = await alice.sendMessage({ toUserId: 'bob' }, { epochHash: current.epochHash, body: [['秘密-canary', null], [], null] }).then(() => '', (err: Error & { requestId: string }) => err.requestId);
		forgeReceipt = true;
		const rejected = await alice.call('retrySend', [requestId]).then(() => false, () => true);
		if (!rejected || !(await alice.call('pendingSends', [])).includes(requestId)) throw new Error('Unverified send acknowledged');
		forgeReceipt = false;
		const msg = await alice.call('retrySend', [requestId, site.publicKey]);
		const retried = firstWire === msg.wire && (await alice.call('pendingSends', [])).length === 0;
		const decoded = await bob.decryptMessage(msg, device, site.publicKey);
		const stamp: Crypto.DeliveryStamp = [unpack(msg.stampBody) as Crypto.StampBody, unpack(msg.serverStamp) as Crypto.HybridPair];
		const anchor: Crypto.OpeningAnchor = { deviceKey: device, siteKey: site.publicKey, dmUsers: ['alice', 'bob'], authStateHash: stamp[0][14],
			receiptHash: h.computeReceiptHash(stamp), epochAuthProof: unpack(current.commit), actorCertChain: cert };
		const selection = { message: msg, anchor };
		const peerCert = unpack(b.deviceCert) as typeof cert;
		const peer = { userId: 'bob', deviceId: b.deviceId, directoryRev: 1, full: true, active: true, publicKey: peerCert[0][4] as Crypto.HybridPair };
		const receipt = await bob.call('peerVerified', [selection, peer]);
		const opening = await bob.call('selectiveOpening', [{ ...selection, peerReceipt: receipt, peerDevice: peer }]);
		const verified = await h.verifySelectiveOpening(origin, opening, anchor, { peer });
		const expiresAt = Date.now() + 60000;
		const bound = [1, origin, 'key', 'case', setup.convId, 'm1', 'bob', 'reporter'];
		const sealed = await bob.call('sealEvidence', [{ caseKeyId: 'key', reportId: 'case', role: 'reporter', operation: 'report', round: 1, requestId: 'req',
			convId: setup.convId, mainMessageId: 'm1', selections: [selection], statement: 'statement-canary', key: { publicKey: caseKey.publicKey, expiresAt,
				signature: h.hybridSign(origin, 'case-key', [...bound, caseKey.publicKey, expiresAt], moderation.secretKey) } }]);
		const ctx = [...bound, 'report', 1, 'req'];
		const [envelope, evidence] = unpack(sealed.chatEvidence) as readonly [Crypto.Envelope, Crypto.Sealed];
		const submissionKey = await h.unwrapKey(origin, caseKey.secretKey, caseKey.publicKey, envelope, ['case-key', ctx]);
		const opened = h.decodeCbor(await h.open(submissionKey, origin, ['case-evidence', ctx], evidence)) as Crypto.Cbor[];
		const reply = await bob.sendMessage({ toUserId: 'alice' }, { epochHash: current.epochHash, body: [['reply-canary', null], [], null] }) as typeof msg;
		const replyStamp: Crypto.DeliveryStamp = [unpack(reply.stampBody) as Crypto.StampBody, unpack(reply.serverStamp) as Crypto.HybridPair];
		const replyAnchor = { ...anchor, receiptHash: h.computeReceiptHash(replyStamp), deviceKey: peer.publicKey, actorCertChain: peerCert };
		const appealBinding = [1, origin, 'key', 'case', setup.convId, 'm1', 'alice', 'respondent'];
		const appeal = await alice.call('sealEvidence', [{ caseKeyId: 'key', reportId: 'case', role: 'respondent', operation: 'appeal', round: 1, requestId: 'a1',
			convId: setup.convId, mainMessageId: 'm1', selections: [selection, { message: reply, anchor: replyAnchor }], statement: 'appeal', key: { publicKey: caseKey.publicKey, expiresAt,
				signature: h.hybridSign(origin, 'case-key', [...appealBinding, caseKey.publicKey, expiresAt], moderation.secretKey) } }]);
		const [appealEnvelope, appealCipher] = unpack(appeal.chatEvidence) as readonly [Crypto.Envelope, Crypto.Sealed];
		const appealCtx = [...appealBinding, 'appeal', 1, 'a1'];
		const appealKey = await h.unwrapKey(origin, caseKey.secretKey, caseKey.publicKey, appealEnvelope, ['case-key', appealCtx]);
		const [, evidenceItems] = h.decodeCbor(await h.open(appealKey, origin, ['case-evidence', appealCtx], appealCipher)) as readonly [string, Crypto.SelectiveOpening[]];
		const appealTexts = await Promise.all(evidenceItems.map(async (o, i) => (await h.verifySelectiveOpening(origin, o, [anchor, replyAnchor][i]))[0][0]));
		const first: Crypto.Contact = ['alice', 1, unpack(a.ik) as Crypto.HybridPair];
		const second: Crypto.Contact = ['bob', 1, unpack(b.ik) as Crypto.HybridPair];
		const qr = await alice.call('encodeContactQr', [first, second]);
		const checked = await bob.call('verifyContactQr', [qr, second, first]);
		const altered = await bob.decryptMessage({ ...msg, serverStamp: a.ik }, device, site.publicKey).then(() => '', (err: Error) => err.message);
		const room = await alice.call('createEpoch', [{ ...setup, convId: h.computeRoomConvId(origin, 'room') }]);
		const history = { roomId: 'room', policyRev: 1, historyVisibleToNewMembers: true, grantee: recipients[1], joinReceiptHash: new Uint8Array(48), joinEpoch: 2, epochs: [room.epochHash] };
		const grants = await alice.call('rewrapRoomHistory', [history]);
		const accepted = await bob.call('acceptRoomHistory', [history, grants[0], room.commit, room.epochHash, device]);
		const meta = await alice.call('encryptRoomMetadata', ['room', room.epochHash, 1, 'old room', 'history']);
		const roomMeta = await bob.call('decryptRoomMetadata', ['room', accepted, 1, meta.cipher, meta.record, device, device]);
		const denied = await alice.call('rewrapRoomHistory', [{ ...history, historyVisibleToNewMembers: false }]).then(() => '', (e: Error) => e.message);
		const [fields, signer, signature] = unpack(grants[0].record) as readonly [Crypto.Cbor, string, Crypto.HybridPair];
		alice.lock();
		bob.lock();
		return { body: decoded.body, verified, statement: opened[0], qr: checked.length, altered, denied, roomMeta, retried, appealTexts,
			grant: signer === a.deviceId && h.hybridVerify(origin, 'history-grant', fields, signature, device), params };
	});
	expect(result.body).toEqual([['秘密-canary', null], [], null]);
	expect(result.verified).toEqual(result.body);
	expect(result.statement).toBe('statement-canary');
	expect(result.qr).toBe(7);
	expect(result.grant).toBe(true);
	expect(result.retried).toBe(true);
	expect(result.appealTexts).toEqual(['秘密-canary', 'reply-canary']);
	expect(result.roomMeta).toEqual({ name: 'old room', description: 'history' });
	expect(result.denied).toBe('VERIFICATION_FAILED');
	expect(result.altered).toBe('VERIFICATION_FAILED');
	expect(JSON.stringify(result.params)).not.toContain('秘密-canary');
}, 30000);

test('two unlocked devices renew a seven day lease, skip revoked grants and accept CAS conflicts', async () => {
	const result = await page.evaluate(async () => {
		const { Runtime, crypto: h } = window.hlTest;
		const calls: Record<string, unknown>[] = [];
		let releaseWinner: () => void;
		const competingRequest = new Promise<void>(resolve => { releaseWinner = resolve; });
		const api: ApiTransport = async <T>(endpoint: string, data: Record<string, unknown>) => {
			if (endpoint === 'heartlink/directory/get') return directory as T;
			if (endpoint === 'heartlink/agents/list') return [] as T;
			if (endpoint !== 'heartlink/agents/renew') throw new Error('unexpected endpoint');
			calls.push(data);
			if (calls.length > 1) {
				releaseWinner();
				throw new Error('HEARTLINK_CONFLICT');
			}
			await competingRequest;
			return {} as T;
		};
		const a = new Runtime(api);
		await a.unlock('alice');
		const account = await a.call('generateIdentity', ['a']);
		const directory = await window.directoryFixture(account);
		const b = new Runtime(api);
		await b.unlock('alice');
		const now = Date.now();
		const day = 86400000;
		const base: AgentGrant = { delegationId: 'old', agentDeviceId: 'agent', signingPk: h.generateHybridSignKeyPair().publicKey,
			kemPk: h.xwingKeyGen().publicKey, tokenBindingId: 'binding', mode: 'read_only', scopeKind: 'all_dms', scopeValues: [],
			historyMode: 'from_grant', identityGen: 1, securityRev: 1, autoRenew: true, revoked: false, serial: 4, lastRenewedAt: now - day, expiresAt: now + 6 * day };
		const page = await a.call('sealAgentManifest', [{ revision: 1, identityGen: 1, securityRev: 1, missingEnvelopes: {},
			grants: [base, { ...base, delegationId: 'fresh', lastRenewedAt: now }, { ...base, delegationId: 'revoked', revoked: true }, { ...base, securityRev: 0 }] }]);
		await Promise.all([a.call('syncAgentManifest', [page]), b.call('syncAgentManifest', [page])]);
		await a.call('resumeAgents', []);
		for (const params of calls) {
			const keys = Object.keys(params).sort().join(',');
			if (keys !== 'delegCert,delegationId,deviceId,directorySignature,envelopes,expectedDirectoryRev,expectedSecurityRev,expectedSerial,opId,signature') throw new Error(keys);
			const pk = (h.decodeCbor(h.fromBase64Url(account.deviceCert)) as readonly [readonly Crypto.Cbor[]])[0][4] as Crypto.HybridPair;
			const signed = ['alice', 'renew', 'old', String(params.opId), 1, 1, [String(params.delegCert), []]];
			if (!h.hybridVerify(location.origin, 'agent-management', signed, h.decodeCbor(h.fromBase64Url(String(params.signature))) as Crypto.HybridPair, pk)) throw new Error('Invalid renew signature');
		}
		const [fields, sig] = h.decodeCbor(h.fromBase64Url(calls[0].delegCert as string)) as readonly [readonly Crypto.Cbor[], Crypto.HybridPair];
		const valid = h.hybridVerify(location.origin, 'delegation', fields, sig, h.decodeCbor(h.fromBase64Url(account.ik)) as Crypto.HybridPair);
		await a.lockAndWipeForSignout('alice');
		await b.unlock('alice');
		const after = b.state.status;
		b.lock();
		return { attempts: calls.map(v => [v.delegationId, v.expectedSerial]), serial: fields[15], duration: Number(fields[14]) - Number(fields[13]), valid, after };
	});
	expect(result).toEqual({ attempts: [['old', 4], ['old', 4]], serial: 5, duration: 7 * 86400000, valid: true, after: 'setup' });
}, 30000);

test('signout clears credentials and terminates a memory-only worker when IndexedDB.open is blocked', async () => {
	await page.context().route('**/*worker*.js', route => {
		const part = assets.get(new URL(route.request().url()).pathname);
		if (!part) return route.abort();
		return route.fulfill({ contentType: 'text/javascript', body: 'indexedDB.open = () => { throw new Error("blocked"); };\n' + part });
	});
	const result = await page.evaluate(async () => {
		const { shared, signout } = window.hlTest;
		indexedDB.open = () => { throw new Error('blocked'); };
		await shared.unlock('private');
		const mode = shared.state.storageMode;
		localStorage.setItem('account', 'credential');
		await signout();
		return { mode, status: shared.state.status, keys: Object.keys(localStorage) };
	});
	expect(result).toEqual({ mode: 'memory_only', status: 'locked', keys: [] });
});

test.each(['recovery-code', 'threshold'] as const)('onboarding backs up %s, retries the same writes and registers the restored device', async mode => {
	const roots = mode === 'threshold' ? (await vaultNetwork()).roots : null;
	const result = await page.evaluate(async roots => {
		const { Runtime, crypto: h } = window.hlTest;
		const rows = new Map<string, entities.HeartlinkVaultBlobsPutResponse>();
		const registrations: string[] = [];
		let directory: entities.HeartlinkDirectoryGetResponse;
		let breakBackup = true;
		let deviceId = '';
		const unpack = (v: string) => h.decodeCbor(h.fromBase64Url(v));
		const api: ApiTransport = async <T>(endpoint: string, p: Record<string, unknown>) => {
			if (endpoint === 'heartlink/vault/ticket') return { ticket: await window.vaultTicket(p.nodeId as Crypto.NodeId, p.op as Operation) } as T;
			if (endpoint === 'heartlink/identity/register') {
				// Simulate a site upgraded after the browser. It commits the identity and ignores the sealed batch.
				const { initialVault, ...identity } = p;
				if (roots && !registrations.length) {
					if (typeof initialVault !== 'string' || (unpack(initialVault) as Crypto.Cbor[]).length !== 9) throw new Error('Missing sealed vault');
				} else if (initialVault !== undefined) throw new Error('Unexpected sealed vault');
				if (Object.keys(identity).sort().join() !== 'archiveSignature,deviceCert,directorySignature,expectedDirectoryRev,expectedSecurityRev,ik,inboxArchive,inboxBundle,opId,opaqueAccountId,password,proofOfPossession,reset,token') throw new Error('Bad registration');
				if (roots) await window.enableCloudRecovery(String(p.ik), false);
				registrations.push(JSON.stringify(identity));
				directory = await window.directoryFixture(identity as unknown as PublicRegistration);
				rows.set('inbox-archive:1-1:1', { userId: 'alice', kind: 'inbox-archive', objectId: '1-1', revision: 1, keyGen: 1, providerId: 'account', prevHash: '',
					opId: String(p.opId), headHash: '', ciphertext: String(p.inboxArchive), writerSig: String(p.archiveSignature) });
				return { directoryRev: 1, securityRev: 1, ktRef: '0' } as T;
			}
			if (endpoint === 'heartlink/directory/get') return directory as T;
			if (endpoint === 'heartlink/vault/blobs/put') {
				const isPinRotation = p.kind === 'pin-slot' && p.expectedHead !== h.toBase64Url(new Uint8Array(48));
				const { pinRelay, ...backup } = p;
				if (roots && isPinRotation) {
					if (typeof pinRelay !== 'string' || (unpack(pinRelay) as Crypto.Cbor[]).length !== 3) throw new Error('Missing sealed replacement');
				} else if (pinRelay !== undefined) throw new Error('Unexpected sealed replacement');
				const expectedKeys = isPinRotation
					? 'blob,deviceId,expectedHead,keyGen,kind,objectId,opId,password,providerId,signature,token'
					: 'blob,deviceId,expectedHead,keyGen,kind,objectId,opId,providerId,signature';
				if (Object.keys(backup).sort().join() !== expectedKeys) throw new Error('Bad backup');
				const body = ['alice', p.kind, p.objectId, p.expectedHead, p.providerId, p.keyGen, p.deviceId, p.blob, p.opId] as Crypto.Cbor[];
				const [cert] = unpack(directory.devices[0].ownerCert) as readonly [readonly Crypto.Cbor[]];
				if (!h.hybridVerify(location.origin, 'vault-blob', body, unpack(String(p.signature)) as Crypto.HybridPair, cert[4] as Crypto.HybridPair)) throw new Error('Bad writer');
				const revision = Number(p.keyGen);
				const k = p.kind + ':' + p.objectId + ':' + revision;
				const row = { userId: 'alice', kind: String(p.kind), objectId: String(p.objectId), revision, keyGen: Number(p.keyGen), providerId: String(p.providerId),
					prevHash: String(p.expectedHead), ciphertext: String(p.blob), writerSig: String(p.signature), opId: String(p.opId), headHash: h.toBase64Url(h.hashStructure([body, String(p.signature)])) };
				if (rows.has(k) && rows.get(k)!.headHash !== row.headHash) throw new Error('HEARTLINK_CONFLICT');
				rows.set(k, row);
				if (breakBackup && p.kind === 'pin-slot') { breakBackup = false; throw new Error('NETWORK_ERROR'); }
				return row as T;
			}
			if (endpoint === 'heartlink/vault/blobs/get') {
				const row = rows.get(p.kind + ':' + p.objectId + ':' + p.revision);
				if (!row) throw new Error('HEARTLINK_ACCESS_DENIED');
				return row as T;
			}
			if (endpoint === 'heartlink/devices/register') {
				if (Object.keys(p).sort().join() !== 'deviceCert,directorySignature,expectedDirectoryRev,expectedSecurityRev,opId,password,proofOfPossession') throw new Error('Bad device registration');
				const [cert] = unpack(String(p.deviceCert)) as readonly [readonly Crypto.Cbor[]];
				deviceId = String(cert[2]);
				const [oldRow, oldValue] = unpack(directory.kt.event) as [Crypto.Cbor[], Crypto.Cbor[]];
				const next = [...oldValue];
				next[0] = 2;
				next[6] = h.T(location.origin, 'device', [[directory.devices[0].deviceId, h.hashStructure(unpack(directory.devices[0].ownerCert)), 'active'], [deviceId, h.hashStructure(unpack(String(p.deviceCert))), 'active']]);
				const fields = ['heartlink-directory-v1', 'add-full-device', oldRow[1], 1, 2, h.hashStructure(oldRow), h.sha384(h.domainEncode(location.origin, 'directory-value', [next]))];
				if (!h.hybridVerify(location.origin, 'kt-event', fields, unpack(String(p.directorySignature)) as Crypto.HybridPair, unpack(directory.identity.ik) as Crypto.HybridPair)) throw new Error('Bad directory signature');
				return {} as T;
			}
			throw new Error('Unexpected endpoint');
		};
		const nodeKeys = roots && Object.fromEntries(Object.entries(roots).map(([k, v]) => [k, unpack(v)])) as Record<Crypto.NodeId, Crypto.HybridPair>;
		const app = new Runtime(api, nodeKeys ? { vault: { nodeKeys, providerId: 'test', profileId: 'v1' } } : {});
		const input = { pin: '000001', password: 'pass', token: 'otp' };
		await app.unlock('alice');
		const failed = await app.completeOnboardingWithPin(input).then(() => false, () => true);
		app.lock();
		await app.unlock('alice');
		const pending = app.state.status;
		const saved = await app.completeOnboardingWithPin(input);
		const ready = app.state.status;
		const rotateWithoutPassword = await app.rotatePinWithCurrentDevice({ pin: '000002' }).then(() => '', (e: Error) => e.message);
		if (rotateWithoutPassword !== 'PASSWORD_REQUIRED') throw new Error('Expected PASSWORD_REQUIRED on rotate without password');
		const rotated = await app.rotatePinWithCurrentDevice({ pin: '000002', password: 'pass', token: 'otp' });
		const secret = roots ? '000002' : rotated.recoveryCode!;
		const encrypted = Array.from(rows.values()).every(r => !r.ciphertext.includes(secret) && !r.ciphertext.includes('000002'));
		if (roots) await window.enableCloudRecovery(directory!.identity.ik, true);
		await app.lockAndWipeForSignout('alice');
		await app.unlock('alice');
		const { deviceId: recovered } = await app.recoverDeviceWithPin({ pin: secret, password: 'pass' });
		return { failed, pending, ready, replay: registrations.length === 2 && registrations[0] === registrations[1], rotated: roots ? saved.recoveryCode === null && rotated.recoveryCode === null : secret !== saved.recoveryCode,
			encrypted, restored: app.state.status === 'unlocked' && recovered === deviceId, codeBytes: roots ? secret.length : h.fromBase64Url(secret).length };
	}, roots);
	expect(result).toEqual({ failed: true, pending: 'setup', ready: 'unlocked', replay: true, rotated: true, encrypted: true, restored: true, codeBytes: roots ? 6 : 32 });
}, 120000);

test('facades bind contact keys, signed deliveries, report evidence and paginated appeal selections', async () => {
	const result = await page.evaluate(async () => {
		const { Runtime, Store, crypto: h } = window.hlTest;
		const origin = location.origin;
		const site = h.generateHybridSignKeyPair();
		const moderator = h.generateHybridSignKeyPair();
		const caseKey = h.xwingKeyGen();
		const pack = (v: Crypto.Cbor) => h.toBase64Url(h.encodeCbor(v));
		const unpack = (s: string) => h.decodeCbor(h.fromBase64Url(s));
		const registrations: Record<string, Registration> = {};
		const conv = h.computeDmConvId(origin, 'alice', 'bob');
		const convId = h.toBase64Url(conv);
		const dirs: Record<string, entities.HeartlinkDirectoryGetResponse> = {};
		const submissions: string[] = [];
		let epoch: entities.HeartlinkEpochsGetResponse['items'][number];
		const envelopes: Record<string, string> = {};
		let shared: { id: string; wire: string; convId: string; convSeq: string; stampBody: string; serverStamp: string; encryptionVersion: number };
		const calls: string[] = [];
		let controlCount = 0;
		let previousWireHash: Uint8Array | null = null;
		const controls: string[] = [];
		let granted = false;
		let issued = false;
		let badBundle = false;
		const rooms = new Map<string, typeof epoch>();
		let roomMeta: { cipher: string; record: string } | undefined;
		const statements: string[] = [];
		const ticket = 'restricted-ticket';
		const devKey = (actor: string) => (unpack(registrations[actor].deviceCert) as readonly [readonly Crypto.Cbor[]])[0][4] as Crypto.HybridPair;

		function bundle(actor: string, role: string) {
			const expiresAt = Date.now() + 120000;
			const fields = [1, origin, 'key', 'report', conv, 'primary', actor, role, caseKey.publicKey, expiresAt];
			const signature = h.hybridSign(origin, 'case-key', fields, moderator.secretKey);
			return { reportId: 'report', caseKeyId: 'key', casePublicKey: h.toBase64Url(caseKey.publicKey), signature: pack(signature), expiresAt,
				signedBundle: pack([badBundle ? fields.slice(1) : fields, signature]) };
		}

		async function checkSubmission(actor: string, p: Record<string, unknown>, initial: boolean) {
			const ctx = [1, origin, 'key', 'report', conv, 'primary', actor, initial ? 'reporter' : 'respondent', initial ? 'report' : 'appeal', initial ? 0 : 1, String(p.requestId)];
			const evidence = unpack(String(p.chatEvidence)) as readonly [Crypto.Envelope, Crypto.Sealed];
			if (!h.hybridVerify(origin, 'case-submit', [ctx, h.hashStructure(evidence)], unpack(String(initial ? p.signature : p.submissionSignature)) as Crypto.HybridPair, devKey(actor))) throw new Error('Wrong submission signature');
			const sk = await h.unwrapKey(origin, caseKey.secretKey, caseKey.publicKey, evidence[0], ['case-key', ctx]);
			const [statement, openings] = h.decodeCbor(await h.open(sk, origin, ['case-evidence', ctx], evidence[1])) as readonly [string, Crypto.SelectiveOpening[]];
			if (openings.length !== 1 || openings[0][1][2] !== 'primary') throw new Error('Wrong selection');
			statements.push(statement);
			return { reportId: 'report', appealId: 'appeal', state: 'open', version: 2 };
		}

		function transport(actor: string): ApiTransport {
			return async <T>(endpoint: string, p: Record<string, unknown>) => {
				calls.push(JSON.stringify([endpoint, p]));
				if (endpoint === 'heartlink/directory/get') return dirs[String(p.userId)] as T;
				if (endpoint === 'heartlink/agents/list') return [] as T;
				if (endpoint === 'heartlink/epochs/get') {
					const roomEpoch = rooms.get(String(p.convId));
					if (roomEpoch) return { items: [roomEpoch], currentEpoch: 1, headHash: roomEpoch.commitHash, pendingRekey: false, accessRev: 1 } as T;
					if (!epoch) throw new Error('HEARTLINK_ACCESS_DENIED');
					return { items: [epoch], currentEpoch: 1, headHash: epoch.commitHash, pendingRekey: false, accessRev: 1 } as T;
				}
				if (endpoint === 'heartlink/envelopes/list') {
					const [kem, sealed] = unpack(envelopes[actor]) as Crypto.Envelope;
					return { items: [{ epoch: 1, convId, recipientKind: 'account', recipientId: actor, kemCt: h.toBase64Url(kem), sealedKey: pack(sealed) }] } as T;
				}
				if (endpoint === 'chat/messages/create-to-user') {
					submissions.push(String(p.wire));
					if (submissions.length === 1) throw new Error('STALE_EPOCH');
					if (submissions.length === 3) return shared as T;
					const initial = p.initialCommit as import('../../src/utility/heartlink/runtime.js').InitialCommit;
					const c = unpack(initial.commit) as Crypto.EpochCommit;
					const rows = initial.envelopes.map(e => {
						envelopes[e.recipientId] = e.envelope;
						return ['account', e.recipientId, 1, h.hashStructure(unpack(e.envelope))];
					});
					const hash = h.hashStructure(c);
					const revs = c[0][5];
					const device = registrations[actor].deviceId;
					const control = [origin, conv, 'epoch', 1, 'epoch', null, actor, device, Date.now(), null, null, hash, hash, revs, new Uint8Array(48), new Uint8Array(48), 'site'];
					epoch = { epoch: 1, convId, manifest: initial.commit, commitHash: h.toBase64Url(hash), accessHash: h.toBase64Url(c[0][7]), membershipAuth: pack([[], rows, []]), convSeq: '1',
						stampBody: pack(control), serverStamp: pack(h.hybridSign(origin, 'delivery', control, site.secretKey)) } as typeof epoch;
					const wire = unpack(String(p.wire)) as Crypto.MessageWire;
					const auth = h.computeAuthStateHash(origin, actor, 1, unpack(registrations[actor].ik) as Crypto.HybridPair, device, unpack(registrations[actor].deviceCert), hash, c[0][7], revs, 1);
					const body: Crypto.StampBody = [origin, conv, 'primary', 2, 'message', null, actor, device, Date.now(), h.computeCiphertextHash(origin, wire), wire[3], h.computeWireHash(wire),
						hash, revs, auth, new Uint8Array(48), 'site'];
					shared = { id: 'primary', convSeq: '2', convId, encryptionVersion: 1, wire: String(p.wire), stampBody: pack(body), serverStamp: pack(h.signDeliveryStamp(origin, body, wire, site.secretKey)[1]) };
					// The site accepted the message but the HTTP response was lost.
					throw new Error('NETWORK_ERROR');
				}
				if (['chat/messages/react', 'chat/messages/unreact', 'chat/messages/delete'].includes(endpoint)) {
					const wire = unpack(String(p.wire)) as Crypto.MessageWire;
					const kind = wire[0][5];
					if (Object.keys(p).sort().join() !== 'encryptionVersion,expectedEpochHash,messageId,wire' || p.messageId !== 'primary') throw new Error('Bad control routing');
					const ref = kind === 'unreact' ? 'control-1' : null;
					const expectedPrev = kind === 'delete' ? h.computeWireHash(unpack(shared.wire) as Crypto.MessageWire) : previousWireHash;
					if (!h.sameCbor(wire[0][12], expectedPrev) || wire[0][13] !== ref || wire[0][6] !== 'primary') throw new Error('Bad control binding');
					previousWireHash = h.computeWireHash(wire);
					const id = 'control-' + (++controlCount);
					const body: Crypto.StampBody = [origin, conv, id, 2 + controlCount, kind, 'primary', actor, registrations[actor].deviceId, Date.now(),
						h.computeCiphertextHash(origin, wire), wire[3], previousWireHash, wire[0][4], (unpack(epoch.manifest) as Crypto.EpochCommit)[0][5],
						new Uint8Array(48), new Uint8Array(48), 'site'];
					controls.push(kind);
					return { id, convId, convSeq: String(body[3]), stampBody: pack(body), serverStamp: pack(h.signDeliveryStamp(origin, body, wire, site.secretKey)[1]) } as T;
				}
				if (endpoint === 'heartlink/envelopes/grant') {
					const signed = [actor, String(p.delegationId), Number(p.expectedSerial), convId, 1, h.hashStructure(unpack(String(p.envelope)))];
					granted = Object.keys(p).sort().join() === 'convId,delegationId,deviceId,envelope,epoch,expectedSerial,signature' &&
						h.hybridVerify(origin, 'agent-grant', signed, unpack(String(p.signature)) as Crypto.HybridPair, devKey(actor));
					return {} as T;
				}

				if (endpoint === 'chat/rooms/show') return { id: 'room', protocolVersion: 1, ownerId: 'alice', metaRev: 8, policyRev: 4 } as T;
				if (endpoint === 'chat/rooms/update') {
					const [body, id, sig] = unpack(String(p.policyRecord)) as readonly [readonly Crypto.Cbor[], string, Crypto.HybridPair];
					if (Object.keys(p).sort().join() !== 'historyVisibleToNewMembers,metadataCiphertext,metadataRecord,policyRecord,roomId' ||
						id !== registrations.alice.deviceId || !h.sameCbor(body, ['room', 5, false]) || !h.hybridVerify(origin, 'room-policy', body, sig, devKey('alice'))) throw new Error('Bad room policy');
					roomMeta = { cipher: String(p.metadataCiphertext), record: String(p.metadataRecord) };
					return { id: 'room', metaRev: 9, policyRev: 5 } as T;
				}
				if (endpoint === 'chat/messages/show') return shared as T;
				if (endpoint === 'users/report-abuse') {
					if (p.operation === 'prepare') {
						if (Object.keys(p).sort().join() !== 'convId,deviceId,encryptionVersion,expiresAt,messageId,operation,requestId,signature,userId' ||
							!h.hybridVerify(origin, 'case-device', [actor, registrations[actor].deviceId, 'prepare', Number(p.expiresAt), ['alice', convId, 'primary', String(p.requestId)]], unpack(String(p.signature)) as Crypto.HybridPair, devKey(actor))) throw new Error('Wrong prepare');
						return bundle(actor, 'reporter') as T;
					}
					if (Object.keys(p).sort().join() !== 'caseKeyId,chatEvidence,convId,deviceId,encryptionVersion,expiresAt,operation,reportId,requestId,signature,userId') throw new Error('Wrong report submit');
					return await checkSubmission(actor, p, true) as T;
				}
				const path = endpoint.split('/').at(-1)!;
				const encoded = Object.entries(p).filter(([k]) => k !== 'signature' && k !== 'appealTicket').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) as Crypto.Cbor[];
				const fields = [actor, registrations[actor].deviceId, path, Number(p.expiresAt), h.hashStructure(encoded)];
				if (!h.hybridVerify(origin, 'case-device', fields, unpack(String(p.signature)) as Crypto.HybridPair, devKey(actor))) throw new Error('Wrong appeal signature');
				if (path === 'auth') return { appealTicket: ticket } as T;
				if (p.appealTicket !== ticket) throw new Error('Wrong ticket');
				if (path === 'list') return [] as T;
				if (path === 'show') return { ...bundle(actor, 'respondent'), appealId: 'appeal', mainMessageId: 'primary', convId, round: 1, version: 2, remaining: 3, outcome: null } as T;
				if (path === 'submit') return await checkSubmission(actor, p, false) as T;
				if (path === 'evidence' && !p.convSeq) {
					return (p.after === '1' ? { items: [{ messageId: 'primary', kind: 'message', convSeq: '2', deleted: false }], hasMore: false, after: '2' } :
						{ items: [{ messageId: null, kind: 'epoch', convSeq: '1' }], hasMore: true, after: '1' }) as T;
				}
				if (path === 'evidence' && p.convSeq === '2') {
					const a = registrations.alice;
					return { ...shared, messageId: 'primary', envelopes: [], historicalAuth: pack([[unpack(a.ik), unpack(a.inboxBundle), unpack(a.deviceCert)], [unpack(epoch.manifest), unpack(epoch.membershipAuth),
						unpack(dirs.alice.kt.event)], devKey('alice'), (unpack(shared.stampBody) as Crypto.StampBody)[14]]) } as T;
				}
				throw new Error('Unexpected request');
			};
		}

		const alice = new Runtime(transport('alice'));
		const bob = new Runtime(transport('bob'));
		for (const [id, runtime] of [['alice', alice], ['bob', bob]] as const) {
			await runtime.unlock(id);
			const reg = await runtime.call('generateIdentity', [id]);
			registrations[id] = reg;
			dirs[id] = await window.directoryFixture(reg, convId);
			dirs[id].siteKeys.delivery = pack(site.publicKey);
			dirs[id].siteKeys.moderation = pack(moderator.publicKey);
		}
		const info = await alice.getVerifiedContactInfo('bob');
		const theirs = await bob.getVerifiedContactInfo('alice');
		await alice.verifyAndPersistContactQr('bob', theirs.qrBytes);
		const store = await Store.open(origin, 'alice');
		const [recordId] = await store.transaction('readonly', tx => tx.keys('secret:contact:'));
		const record = h.decodeCbor((await store.loadSecret(recordId.slice('secret:'.length)))!) as Crypto.Cbor[];
		const stored = await store.transaction('readonly', tx => tx.get<{ body: ArrayBuffer }>(recordId));
		const verified = (await alice.getVerifiedContactInfo('bob')).status;
		const receipt = await alice.sendEncryptedMessage({ userId: 'bob' }, { text: 'chat-plaintext-canary' });
		if (submissions.length !== 3 || submissions[0] === submissions[1] || submissions[1] !== submissions[2] ||
			(await alice.call('pendingSends', [])).length !== 0) throw new Error('Expected one fresh epoch and an exact wire retry');
		const decoded = await bob.decryptChatMessage({ ...receipt, encryptionVersion: 1 });
		const hits = await bob.call('search', [convId, 'plaintext-canary']);
		const report = { targetUserId: 'alice', convId, primaryMessageId: 'primary', statement: 'report-plaintext-canary' };
		badBundle = true;
		const refused = await bob.submitEncryptedAbuseReport(report).then(() => false, () => true);
		badBundle = false;
		await bob.submitEncryptedAbuseReport(report);
		const auth = await alice.authenticateAppealSession('alice');
		await alice.listAppeals(auth.appealTicket);
		const appeal = await alice.loadAppealCase('appeal', auth.appealTicket);
		await alice.submitSignedAppeal({ appealId: 'appeal', ticket: auth.appealTicket, selectedMessageIds: ['primary'], statement: 'appeal-plaintext-canary' });
		await bob.sendEncryptedReaction({ userId: 'alice' }, 'primary', 'react', 'reaction-plaintext-canary');
		await bob.sendEncryptedReaction({ userId: 'alice' }, 'primary', 'unreact', 'reaction-plaintext-canary');
		await alice.sendEncryptedDelete({ userId: 'bob' }, 'primary');
		const now = Date.now();
		const grant: AgentGrant = { delegationId: 'assistant', agentDeviceId: 'agent-device', signingPk: h.generateHybridSignKeyPair().publicKey,
			kemPk: h.xwingKeyGen().publicKey, tokenBindingId: 'binding-agent-0001', mode: 'read_only', scopeKind: 'single_conversation', scopeValues: [convId],
			historyMode: 'from_grant', identityGen: 1, securityRev: 1, autoRenew: true, revoked: false, serial: 1, lastRenewedAt: now, expiresAt: now + 7 * 86400000 };
		const missing = [{ peerId: 'bob', convId, epochHash: epoch!.commitHash, historical: false }];
		const manifest = await alice.call('sealAgentManifest', [{ revision: 1, identityGen: 1, securityRev: 1, grants: [grant], missingEnvelopes: { assistant: missing } }]);
		await alice.call('syncAgentManifest', [manifest]);
		const prepared = await alice.call('prepareDelegation', [grant, missing]);
		const oauth = await alice.prepareOAuthDelegationPayload({ grant, delegCert: prepared.delegCert, envelopes: prepared.envelopes, agentProof: 'agent-supplied-proof' });
		const issue = oauth.heartlinkDelegation;
		const payload = [issue.delegCert, issue.envelopes.map(e => [e.convId, e.epoch, e.envelope])];
		issued = JSON.stringify(issue) === oauth.heartlink_delegation && issue.agentProof === 'agent-supplied-proof' && issue.expectedDirectoryRev === 1 && issue.expectedSecurityRev === 1 &&
			h.hybridVerify(origin, 'agent-management', ['alice', 'issue', 'assistant', issue.opId, 1, 1, payload], unpack(issue.signature) as Crypto.HybridPair, devKey('alice'));

		const roomConv = h.computeRoomConvId(origin, 'room');
		const created = await alice.call('createEpoch', [{ convId: roomConv, epoch: 1, rosterRev: 1, reason: 'genesis', parent: new Uint8Array(48),
			directoryRev: [['alice', 1]], rosterHash: new Uint8Array(48), accessHash: new Uint8Array(48), operationProofHash: new Uint8Array(48),
			recipients: [{ kind: 'account', id: 'alice', gen: 1, publicKey: (unpack(registrations.alice.inboxBundle) as Crypto.Cbor[])[3] as Uint8Array }] }]);
		const hash = h.fromBase64Url(created.epochHash);
		const roomStamp = [origin, roomConv, 'genesis', 1, 'epoch', null, 'alice', registrations.alice.deviceId, Date.now(), null, null, hash, hash, [['alice', 1]], new Uint8Array(48), new Uint8Array(48), 'site'];
		rooms.set(h.toBase64Url(roomConv), { ...epoch!, epoch: 1, convId: h.toBase64Url(roomConv), commitHash: created.epochHash, manifest: created.commit, stampBody: pack(roomStamp), serverStamp: pack(h.hybridSign(origin, 'delivery', roomStamp, site.secretKey)) });
		await alice.buildAndSubmitRoomUpdate('room', { name: 'room-plaintext-canary', description: 'description-plaintext-canary', historyVisibleToNewMembers: false });
		const opened = await alice.call('decryptRoomMetadata', ['room', created.epochHash, 9, roomMeta!.cipher, roomMeta!.record, devKey('alice'), devKey('alice')]);

		store.close();
		alice.lock();
		bob.lock();
		return { room: opened, verified, compare: theirs.bilateralCode === info.bilateralCode && info.bilateralCode.length === 32, sealed: stored?.body instanceof ArrayBuffer,
			digest: record.length === 6 && h.sameCbor(record[2], h.hashStructure(unpack(registrations.bob.ik))), decoded: decoded.text, indexed: hits.length,
			refused, selectable: appeal.messages.map(m => m.messageId), statements, controls, granted, issued, leak: calls.some(c => c.includes('plaintext-canary')) };
	});
	expect(result).toEqual({ room: { name: 'room-plaintext-canary', description: 'description-plaintext-canary' }, verified: 'verified', compare: true, sealed: true, digest: true, decoded: 'chat-plaintext-canary', indexed: 1, refused: true,
		selectable: ['primary'], controls: ['react', 'unreact', 'delete'], granted: true, issued: true, statements: ['report-plaintext-canary', 'appeal-plaintext-canary'], leak: false });
}, 30000);

test('signout retains a retry marker for a known persistent account until its database is erased', async () => {
	const result = await page.evaluate(async () => {
		const { shared, signout } = window.hlTest;
		await shared.unlock('private');
		await shared.call('saveDraft', ['conversation', 'private draft']);
		const original = indexedDB.open;
		indexedDB.open = () => { throw new Error('blocked'); };
		localStorage.setItem('account', 'credential');
		await signout();
		const saved = Object.keys(localStorage);
		indexedDB.open = original;
		await shared.unlock('private');
		const draft = await shared.call('loadDraft', ['conversation']);
		const cleared = Object.keys(localStorage).length === 0;
		shared.lock();
		return { marker: saved.length === 1 && saved[0].startsWith('heartlink-pending-wipe:'), draft, cleared };
	});
	expect(result).toEqual({ marker: true, draft: undefined, cleared: true });
});

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { encodeCbor, hashStructure, hybridSign, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import type { AgentDevice } from './keystore.js';
import { assertAgent, HeartlinkAgentError, transportError, verified } from './errors.js';

export type AgentEndpoint =
	| 'chat/messages/user-timeline' | 'chat/messages/room-timeline'
	| 'chat/messages/create-to-user' | 'chat/messages/create-to-room'
	| 'heartlink/sync' | 'heartlink/epochs/get' | 'heartlink/envelopes/list'
	| 'heartlink/agents/challenge' | 'heartlink/agents/token-refresh';

export interface AgentTransport {
	request(endpoint: AgentEndpoint, params: Record<string, unknown>, credential?: string | null): Promise<unknown>;
}

/** Allows a generated APIClient whose parameter type depends on the endpoint. */
export interface AgentApiClientTransport {
	request(endpoint: AgentEndpoint, params: never, credential?: string | null): Promise<unknown>;
}

export type AgentScope =
	| { scopeKind: 'all_dms'; scopeValues?: readonly [] }
	| { scopeKind: 'allowlist_peers'; scopeValues: readonly string[] }
	| { scopeKind: 'single_conversation'; scopeValues: readonly [convId: string] };

export interface AgentCredentials {
	accessToken: string;
	refreshHandle: string;
	expiresAt: number;
	serial?: number;
}

export type AgentDelegation = AgentScope & AgentCredentials & {
	mode: 'read_only' | 'read_write';
	delegationId: string;
	agentDeviceId: string;
	tokenBindingId: string;
	/** Established DMs supplied with consent, or restored by the host from a trusted local source. */
	knownPeerIds?: readonly string[];
};

interface Challenge {
	nonce: string;
	tokenBindingId: string;
	expiresAt: number;
}

const refreshPath = 'heartlink/agents/token-refresh';
const refreshLeadTime = 24 * 60 * 60 * 1000;

export function pack(value: Cbor) {
	return toBase64Url(encodeCbor(value));
}

// HeartlinkAgentService signs sorted JSON object entries represented as CBOR tuples.
function requestBody(value: unknown): Cbor {
	if (Array.isArray(value)) return value.map(requestBody);
	if (value && typeof value === 'object') {
		return Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
			.map(([key, item]) => [key, requestBody(item)]);
	}
	assertAgent(value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean');
	return value;
}

export class AgentApi {
	#origin: string;
	#transport: AgentTransport;
	#device: AgentDevice;
	#delegation?: AgentDelegation;
	#credential?: string;
	#credentials?: AgentCredentials;
	#refreshing?: Promise<AgentCredentials>;
	#earlyRefreshExpiry?: number;
	#saveCredentials: (value: AgentCredentials) => Promise<void>;

	constructor(options: {
		origin: string;
		transport?: AgentTransport | AgentApiClientTransport | typeof fetch;
		device: AgentDevice;
		delegation?: AgentDelegation;
		credential?: string;
		credentials?: AgentCredentials;
		saveCredentials: (value: AgentCredentials) => Promise<void>;
	}) {
		this.#origin = options.origin;
		this.#device = options.device;
		this.#delegation = options.delegation;
		this.#credential = options.credential;
		this.#credentials = options.credentials;
		this.#saveCredentials = options.saveCredentials;
		if (options.transport && typeof options.transport !== 'function') {
			this.#transport = options.transport as AgentTransport;
		} else {
			const send: typeof fetch = options.transport ?? ((input, init) => fetch(input, init));
			this.#transport = {
				async request(endpoint, params, credential) {
					const headers: Record<string, string> = {
						'Content-Type': 'application/json',
						'X-Camp-Client': options.delegation ? 'third-party-v1' : 'web-v1',
					};
					if (credential) headers.Authorization = 'Bearer ' + credential;
					const response = await send(options.origin + '/api/' + endpoint, {
						method: 'POST',
						body: JSON.stringify(params),
						headers,
						credentials: 'omit',
						cache: 'no-store',
						redirect: 'error',
					});
					if (response.status === 204) return undefined;
					const body: unknown = await response.json();
					if (!response.ok) throw transportError(body);
					return body;
				},
			};
		}
	}

	async #request<T>(endpoint: AgentEndpoint, params: Record<string, unknown>, credential?: string | null): Promise<T> {
		try {
			return await this.#transport.request(endpoint, params, credential) as T;
		} catch (error) {
			throw transportError(error);
		}
	}

	async #proof(path: AgentEndpoint, digest: Uint8Array) {
		const tokenBindingId = this.#delegation!.tokenBindingId;
		const challenge = await this.#request<Challenge>('heartlink/agents/challenge', { tokenBindingId }, null);
		return verified(() => {
			assertAgent(challenge?.tokenBindingId === tokenBindingId && typeof challenge.nonce === 'string' &&
				Number.isSafeInteger(challenge.expiresAt) && challenge.expiresAt > Date.now(), 'TAMPERED_REJECTED');
			return pack([challenge.nonce, hybridSign(this.#origin, 'agent-pop',
				[challenge.nonce, 'POST', path, digest, tokenBindingId, challenge.expiresAt], this.#device.signingSecret)]);
		});
	}

	async refresh(): Promise<AgentCredentials> {
		assertAgent(this.#delegation && this.#credentials, 'SCOPE_DENIED');
		if (this.#refreshing) return this.#refreshing;
		const { tokenBindingId } = this.#delegation;
		const { refreshHandle, expiresAt } = this.#credentials;
		this.#refreshing = (async () => {
			const agentProof = await this.#proof(refreshPath, hashStructure(refreshHandle));
			const reply = await this.#request<Required<AgentCredentials>>(refreshPath, { tokenBindingId, refreshHandle, agentProof }, null);
			assertAgent(typeof reply?.accessToken === 'string' && !!reply.accessToken && typeof reply.refreshHandle === 'string' &&
				!!reply.refreshHandle && Number.isSafeInteger(reply.expiresAt) && reply.expiresAt > Date.now() &&
				Number.isSafeInteger(reply.serial) && reply.serial >= 1, 'TAMPERED_REJECTED');
			const next = { accessToken: reply.accessToken, refreshHandle: reply.refreshHandle, expiresAt: reply.expiresAt, serial: reply.serial };
			// The service already rotated the handle, so keep the replacement even if durable storage fails.
			this.#credentials = next;
			this.#earlyRefreshExpiry = next.expiresAt === expiresAt ? expiresAt : undefined;
			await this.#saveCredentials(next);
			return next;
		})();
		try {
			return await this.#refreshing;
		} finally {
			this.#refreshing = undefined;
		}
	}

	async request<T>(endpoint: AgentEndpoint, params: Record<string, unknown>): Promise<T> {
		if (!this.#credentials) return this.#request(endpoint, params, this.#credential);
		if (this.#refreshing) await this.#refreshing;
		const { expiresAt } = this.#credentials;
		const remaining = expiresAt - Date.now();
		let refreshed = false;
		if (remaining <= 0 || (remaining < refreshLeadTime && this.#earlyRefreshExpiry !== expiresAt)) {
			await this.refresh();
			refreshed = true;
		}
		const digest = hashStructure(requestBody(params));
		const send = async (credentials: AgentCredentials) => {
			const agentProof = await this.#proof(endpoint, digest);
			return this.#request<T>(endpoint, { ...params, agentProof }, credentials.accessToken);
		};
		const credentials = this.#credentials;
		try {
			return await send(credentials);
		} catch (error) {
			if (!(error instanceof HeartlinkAgentError)) throw error;
			if (this.#credentials !== credentials && ['AUTHENTICATION_FAILED', 'DEVICE_REVOKED', 'DELEGATION_EXPIRED'].includes(error.code)) {
				return send(this.#credentials);
			}
			if (refreshed || (error.code !== 'DELEGATION_EXPIRED' && error.code !== 'AUTHENTICATION_FAILED')) throw error;
			return send(await this.refresh());
		}
	}
}

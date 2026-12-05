/* tslint:disable */
/* eslint-disable */

export function heartChainDecrypt(state_json: string, local_user_id: string, local_device_id: number, envelope_json: string, accept_identity_change: boolean): string;

export function heartChainEncrypt(state_json: string, sender_user_id: string, sender_device_id: number, bundles_json: string, plaintext: string, accept_identity_change: boolean): string;

export function heartChainGenerateDevice(): string;

export function heartChainHasSession(state_json: string, user_id: string, device_id: number, identity_ed25519: string): boolean;

export function heartChainLocalIdentity(state_json: string): string;

export function heartChainPublicBundle(state_json: string): string;

export function heartChainReplenish(state_json: string, count: number): string;

export function heartChainSafetyNumber(local_json: string, remote_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly heartChainDecrypt: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly heartChainEncrypt: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly heartChainGenerateDevice: () => [number, number, number, number];
    readonly heartChainHasSession: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly heartChainLocalIdentity: (a: number, b: number) => [number, number, number, number];
    readonly heartChainPublicBundle: (a: number, b: number) => [number, number, number, number];
    readonly heartChainReplenish: (a: number, b: number, c: number) => [number, number, number, number];
    readonly heartChainSafetyNumber: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

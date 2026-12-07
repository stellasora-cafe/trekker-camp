/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

type Operation =
	| 'xwing_keygen_from_seed' | 'xwing_encaps_derand' | 'xwing_decaps'
	| 'mldsa65_keygen' | 'mldsa65_sign' | 'mldsa65_verify'
	| 'ed25519_keygen' | 'ed25519_sign' | 'argon2id_pin';

type Exports = Record<Operation, (...args: number[]) => number> & {
	memory: WebAssembly.Memory;
	__stack_pointer: WebAssembly.Global<'i32'>;
	heartlink_abi_version: () => number;
	alloc: (length: number) => number;
	wipe: (ptr: number, length: number) => void;
	dealloc: (ptr: number, length: number) => void;
	sha384_new: () => number;
	sha384_update: (state: number, ptr: number, len: number) => void;
	sha384_finish: (state: number, ptr: number) => void;
	sha384_destroy: (state: number) => void;
};

interface Core { exports: Exports; stackTop: number; failed: boolean }
type Source = BufferSource | URL | string;
let core: Core | undefined;
let loading: Promise<boolean> | undefined;
const filename = 'heartlink_crypto_wasm.wasm';

async function load(source: Source): Promise<boolean> {
	try {
		let binary: BufferSource;
		if (typeof source === 'string' || source instanceof URL) {
			const process = (globalThis as typeof globalThis & { process?: {
				getBuiltinModule?: (name: string) => { readFile: (url: URL) => Promise<Uint8Array<ArrayBuffer>> };
			} }).process;
			const url = source instanceof URL ? source : new URL(source, globalThis.location?.href ?? import.meta.url);
			const fs = url.protocol === 'file:' ? process?.getBuiltinModule?.('node:fs/promises') : undefined;
			if (fs) {
				binary = await fs.readFile(url);
			} else {
				const response = await fetch(url);
				if (!response.ok) return false;
				binary = await response.arrayBuffer();
			}
		} else {
			binary = source;
		}

		const { instance } = await WebAssembly.instantiate(binary);
		const exports = instance.exports as unknown as Exports;
		const functions = [
			'heartlink_abi_version', 'alloc', 'wipe', 'dealloc',
			'xwing_keygen_from_seed', 'xwing_encaps_derand', 'xwing_decaps',
			'mldsa65_keygen', 'mldsa65_sign', 'mldsa65_verify', 'ed25519_keygen', 'ed25519_sign',
			'argon2id_pin', 'sha384_new', 'sha384_update', 'sha384_finish', 'sha384_destroy',
		] as const satisfies readonly (keyof Exports)[];
		if (!(exports.memory instanceof WebAssembly.Memory) || !(exports.__stack_pointer instanceof WebAssembly.Global)
			|| !functions.every(name => typeof exports[name] === 'function') || exports.heartlink_abi_version() !== 1) return false;
		const stackTop = exports.__stack_pointer.value;
		if (!Number.isInteger(stackTop) || stackTop <= 0 || stackTop >= exports.memory.buffer.byteLength) return false;
		exports.__stack_pointer.value = stackTop;
		core = { exports, stackTop, failed: false };
		return true;
	} catch {
		return false;
	}
}

/** Load the package's accelerator or a trusted copy supplied by the caller. */
export function initHeartlinkWasm(source: Source = new URL(filename, import.meta.url)): Promise<boolean> {
	if (core) return Promise.resolve(true);
	loading ??= load(source).finally(() => { loading = undefined; });
	return loading;
}

export function isHeartlinkWasmReady(): boolean {
	return core !== undefined;
}

function run<T>(active: Core, operation: (exports: Exports) => T): T {
	if (active.failed) throw new Error('Heartlink WASM instance is unavailable');
	const { exports, stackTop } = active;
	try {
		const result = operation(exports);
		// Clear dead stack frames, including temporary copies in dependencies.
		new Uint8Array(exports.memory.buffer, 0, stackTop).fill(0);
		return result;
	} catch (error) {
		// WASM traps can skip Rust destructors. Retire the instance and clear its heap as well.
		active.failed = true;
		if (core === active) core = undefined;
		new Uint8Array(exports.memory.buffer).fill(0);
		throw error;
	}
}

function withScratch<T>(inputs: readonly Uint8Array[], outputSizes: readonly number[], execute: (wasm: Exports, pointers: number[]) => T): T | undefined {
	const active = core;
	if (!active) return undefined;
	const sizes = [...inputs.map(input => input.length), ...outputSizes];
	const total = sizes.reduce((sum, size) => sum + size, 0);
	if (total > 0x7fffffff) return undefined;
	try {
		return run(active, wasm => {
			const base = wasm.alloc(total) >>> 0;
			if (!base) return undefined;
			try {
				let offset = base;
				const pointers = sizes.map(size => {
					const ptr = offset;
					offset += size;
					return ptr;
				});
				const memory = new Uint8Array(wasm.memory.buffer);
				for (let i = 0; i < inputs.length; i++) memory.set(inputs[i], pointers[i]);
				return execute(wasm, pointers);
			} finally {
				wasm.__stack_pointer.value = active.stackTop;
				wasm.wipe(base, total);
				wasm.dealloc(base, total);
			}
		});
	} catch {
		return undefined;
	}
}

export function wasmCall<const T extends readonly number[]>(operation: Operation, inputs: readonly Uint8Array[], outputSizes: T, ...lengths: number[]): { [K in keyof T]: Uint8Array<ArrayBuffer> } | undefined {
	return withScratch(inputs, outputSizes, (wasm, pointers) => {
		if (wasm[operation](...pointers, ...lengths) !== 1) return undefined;
		// Argon2id can grow memory. Use the current buffer and give each field its own storage.
		const output = new Uint8Array(wasm.memory.buffer);
		return outputSizes.map((size, i) => {
			const ptr = pointers[inputs.length + i];
			return output.slice(ptr, ptr + size);
		}) as { [K in keyof T]: Uint8Array<ArrayBuffer> };
	});
}

export function wasmVerify(publicKey: Uint8Array, input: Uint8Array, signature: Uint8Array): boolean | undefined {
	return withScratch([publicKey, input, signature], [], (wasm, [pk, msg, sig]) => wasm.mldsa65_verify(pk, msg, sig, input.length) === 1);
}

const SHA384_BLOCK = 256 * 1024;

function allocateSha384(active: Core) {
	return run(active, wasm => {
		const ptr = wasm.alloc(SHA384_BLOCK) >>> 0;
		if (!ptr) return undefined;
		const state = wasm.sha384_new() >>> 0;
		if (!state) {
			wasm.dealloc(ptr, SHA384_BLOCK);
			return undefined;
		}
		return {
			update(data: Uint8Array) {
				run(active, exports => {
					const scratch = new Uint8Array(exports.memory.buffer, ptr, SHA384_BLOCK);
					for (let offset = 0; offset < data.length; offset += scratch.length) {
						const part = data.subarray(offset, offset + scratch.length);
						scratch.set(part);
						try {
							exports.sha384_update(state, ptr, part.length);
						} finally {
							exports.__stack_pointer.value = active.stackTop;
							exports.wipe(ptr, part.length);
						}
					}
				});
				return undefined;
			},
			digest() {
				return run(active, exports => {
					try {
						exports.sha384_finish(state, ptr);
						return new Uint8Array(exports.memory.buffer, ptr, 48).slice();
					} finally {
						exports.__stack_pointer.value = active.stackTop;
						exports.wipe(ptr, 48);
					}
				});
			},
			destroy() {
				if (active.failed) return;
				run(active, exports => {
					exports.sha384_destroy(state);
					exports.dealloc(ptr, SHA384_BLOCK);
				});
			},
		};
	});
}

export function wasmSha384() {
	if (!core) return undefined;
	try {
		return allocateSha384(core);
	} catch {
		return undefined;
	}
}

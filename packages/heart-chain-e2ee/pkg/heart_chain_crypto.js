/* @ts-self-types="./heart_chain_crypto.d.ts" */
import * as wasm from "./heart_chain_crypto_bg.wasm";
import { __wbg_set_wasm } from "./heart_chain_crypto_bg.js";

__wbg_set_wasm(wasm);
wasm.__wbindgen_start();
export {
    heartChainDecrypt, heartChainEncrypt, heartChainGenerateDevice, heartChainHasSession, heartChainLocalIdentity, heartChainPublicBundle, heartChainReplenish, heartChainSafetyNumber
} from "./heart_chain_crypto_bg.js";

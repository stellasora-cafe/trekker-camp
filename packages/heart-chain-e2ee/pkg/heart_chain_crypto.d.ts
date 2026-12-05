/* tslint:disable */
/* eslint-disable */

export function heartChainDecrypt(state_json: string, local_user_id: string, local_device_id: number, envelope_json: string, accept_identity_change: boolean): string;

export function heartChainEncrypt(state_json: string, sender_user_id: string, sender_device_id: number, bundles_json: string, plaintext: string, accept_identity_change: boolean): string;

export function heartChainGenerateDevice(): string;

export function heartChainHasSession(state_json: string, user_id: string, device_id: number): boolean;

export function heartChainLocalIdentity(state_json: string): string;

export function heartChainPublicBundle(state_json: string): string;

export function heartChainReplenish(state_json: string, count: number): string;

export function heartChainSafetyNumber(local_json: string, remote_json: string): string;

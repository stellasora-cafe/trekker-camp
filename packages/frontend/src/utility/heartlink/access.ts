/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { heartlinkRuntime } from './runtime.js';
import { errorCode } from './transport.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';

type AccessMode = Awaited<ReturnType<typeof heartlinkRuntime.accessMode>>;
export type PinMode = Exclude<AccessMode, 'unlocked'> | 'rotate';

export function heartlinkError(error: unknown): string {
	const t = i18n.ts._heartlink;
	switch (errorCode(error, 'NETWORK_ERROR')) {
		case 'RATE_LIMIT_EXCEEDED': return i18n.ts.rateLimitExceeded;
		case 'WITNESS_UNAVAILABLE': return t.witnessUnavailable;
		case 'PIN_UNAVAILABLE':
		case 'VAULT_UNCONFIGURED': return t.pinUnavailable;
		case 'DEVICE_REVOKED': return t.deviceRevoked;
		case 'INBOX_EXPIRED': return t.inboxExpired;
		case 'PEER_INBOX_EXPIRED': return t.peerInboxExpired;
		case 'INVITE_REISSUE_REQUIRED': return t.inviteReissueRequired;
		case 'HEARTLINK_ACCESS_DENIED':
		case 'ACCOUNT_LOCKED': return t.accessDenied;
		case 'STORAGE_UNAVAILABLE': return t.pinStorageUnavailable;
		case 'WORKER_FAILED': return t.workerFailed;
		case 'IDENTITY_CHANGED':
		case 'VERIFICATION_FAILED':
		case 'INVALID_HEARTLINK_REQUEST': return t.verificationFailed;
		case 'UPGRADE_REQUIRED':
		case 'REKEY_REQUIRED':
		case 'STALE_EPOCH':
		case 'HEARTLINK_CONFLICT': return t.stateChanged;
		default: return t.pinNetworkError;
	}
}

export async function renewHeartlinkInbox() {
	const t = i18n.ts._heartlink;
	try {
		if (!await heartlinkRuntime.call('inboxNeedsRenewal', [])) {
			os.alert({ type: 'success', text: t.inboxValid });
			return true;
		}
		const { canceled } = await os.confirm({ type: 'warning', title: t.renewInbox, text: t.renewInboxWarning });
		if (canceled) return false;
		const auth = await os.authenticateDialog();
		if (auth.canceled) return false;
		const { password, token } = auth.result;
		await heartlinkRuntime.call('renewInbox', [{ password, ...(token ? { token } : {}) }]);
		os.success();
		return true;
	} catch (error) {
		os.alert({ type: 'error', text: errorCode(error, 'NETWORK_ERROR') === 'HEARTLINK_ACCESS_DENIED' ? t.pinAuthFailed : heartlinkError(error) });
		return false;
	}
}

export function useHeartlinkAccess(userId: string, enabled = () => true) {
	const access = ref<AccessMode | 'checking' | 'failed'>('checking');
	const problem = ref('');
	const storageMode = ref(heartlinkRuntime.state.storageMode);
	const pending = ref(heartlinkRuntime.state.pendingAction);
	let revision = 0;

	function sync() {
		if (!enabled()) return;
		const state = heartlinkRuntime.state;
		storageMode.value = state.storageMode;
		pending.value = state.pendingAction;
		if (state.status === 'locked' || state.userId !== userId) {
			access.value = 'failed';
			problem.value = i18n.ts._heartlink.workerFailed;
		} else if (state.status === 'unlocked') {
			access.value = 'unlocked';
		} else if (state.pendingAction && state.pendingAction !== 'rotate') {
			access.value = state.pendingAction;
		} else if (state.status === 'opening' || access.value === 'unlocked') {
			access.value = 'checking';
		}
	}

	async function refresh() {
		const current = ++revision;
		if (!enabled()) return;
		access.value = 'checking';
		try {
			const mode = await heartlinkRuntime.accessMode(userId);
			if (current !== revision) return;
			access.value = mode;
			sync();
		} catch (error) {
			if (current !== revision) return;
			access.value = 'failed';
			problem.value = heartlinkError(error);
		}
	}

	watch(enabled, refresh);
	onMounted(() => {
		heartlinkRuntime.addEventListener('change', sync);
		void refresh();
	});
	onBeforeUnmount(() => {
		revision++;
		heartlinkRuntime.removeEventListener('change', sync);
	});
	return { access, problem, pending, storageMode, refresh };
}

let active: { userId: string; result: Promise<PinMode | false> } | undefined;

export function openHeartlinkDialog(userId: string, mode: PinMode): Promise<PinMode | false> {
	if (active) return active.userId === userId ? active.result : Promise.resolve(false);
	// Invitations and history may open the dialog without a composer. Start
	// the same one-use handshakes while the dialog component downloads.
	if (heartlinkRuntime.state.userId === userId) heartlinkRuntime.preparePin(mode);
	const result = new Promise<PinMode | false>(resolve => {
		let disposed = false;

		function finish(completed: PinMode | false) {
			if (disposed) return;
			disposed = true;
			void modal.then(({ dispose }) => {
				dispose();
				resolve(heartlinkRuntime.state.userId === userId && heartlinkRuntime.state.status === 'unlocked' ? completed : false);
			});
		}

		const modal = os.popupAsyncWithDialog(import('@/components/HeartlinkPinModal.vue').then(x => x.default), { mode }, {
			// Hand keyboard focus back as soon as the verified operation completes.
			done: finish,
			canceled: () => resolve(false),
			closed: () => finish(false),
		});
		void modal.catch(() => resolve(false));
	}).finally(() => { active = undefined; });
	active = { userId, result };
	return result;
}

export async function ensureHeartlinkUnlocked(userId: string): Promise<boolean> {
	try {
		const mode = await heartlinkRuntime.accessMode(userId);
		return mode === 'unlocked' || !!await openHeartlinkDialog(userId, mode);
	} catch (error) {
		await os.alert({ type: 'error', text: heartlinkError(error) });
		return false;
	}
}

/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { onBeforeUnmount, onMounted, reactive, watch } from 'vue';
import { heartlinkRuntime } from './runtime.js';
import { i18n } from '@/i18n.js';
import type { RoomMetadata } from './chat.js';

type Room = RoomMetadata | null | undefined;

export function useRoomLabels(userId: string, rooms: () => Room[]) {
	const labels = reactive(new Map<string, { record: string; name: string; description: string }>());
	const pending = new Map<string, { record: string; controller: AbortController }>();
	let unlocked = false;

	function clear() {
		for (const request of pending.values()) request.controller.abort();
		pending.clear();
		labels.clear();
	}

	function refresh() {
		const visible = new Map<string, RoomMetadata>();
		for (const room of rooms()) {
			if (room?.protocolVersion !== 1 || !room.metadataRecord) continue;
			if ((visible.get(room.id)?.metaRev ?? -1) < (room.metaRev ?? 0)) visible.set(room.id, room);
		}
		if (!unlocked) {
			if (visible.size && !heartlinkRuntime.state.userId) void heartlinkRuntime.unlock(userId).catch(() => {});
			return;
		}
		for (const id of labels.keys()) if (!visible.has(id)) labels.delete(id);
		for (const [id, request] of pending) {
			if (visible.get(id)?.metadataRecord === request.record) continue;
			request.controller.abort();
			pending.delete(id);
		}
		for (const [id, room] of visible) {
			const record = room.metadataRecord!;
			if (pending.has(id) || labels.get(id)?.record === record) continue;
			const controller = new AbortController();
			pending.set(id, { record, controller });
			void heartlinkRuntime.decryptRoomInfo(id, room, { priority: 'background', signal: controller.signal }).then(meta => {
				if (!controller.signal.aborted) labels.set(id, { record, ...meta });
			}).catch(() => {
				// A member can receive the encrypted name before receiving its history grant.
			}).finally(() => {
				if (!controller.signal.aborted) pending.delete(id);
			});
		}
	}

	function sync() {
		const ready = heartlinkRuntime.state.status === 'unlocked' && heartlinkRuntime.state.userId === userId;
		if (ready === unlocked) return;
		unlocked = ready;
		if (ready) refresh();
		else clear();
	}

	watch(rooms, refresh);
	onMounted(() => {
		heartlinkRuntime.addEventListener('change', sync);
		sync();
		if (!unlocked) refresh();
	});
	onBeforeUnmount(() => {
		heartlinkRuntime.removeEventListener('change', sync);
		clear();
	});
	return (room: Room) => {
		if (room && room.protocolVersion !== 1) return room;
		const label = room && labels.get(room.id);
		return label && label.record === room?.metadataRecord ? label : { name: i18n.ts._heartlink.encryptedRoom, description: '' };
	};
}

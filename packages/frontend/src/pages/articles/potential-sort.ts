/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, ref } from 'vue';
import type { Ref } from 'vue';
import { prefer } from '@/preferences.js';

export function usePotentialSort(grid: Readonly<Ref<HTMLElement | null>>, move: (from: number, to: number) => void) {
	const dragging = ref<number | null>(null);
	const target = ref<number | null>(null);
	const shifts = ref<Record<number, string>>({});
	const animated = computed(() => dragging.value != null && prefer.s.animation);
	const placeholder = computed(() => target.value == null ? null : dragging.value);

	function startDrag(event: DragEvent, index: number) {
		event.stopPropagation();
		dragging.value = index;
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}

	function clearDrag() {
		dragging.value = null;
		target.value = null;
		shifts.value = {};
	}

	function previewMove(event: DragEvent) {
		const list = grid.value;
		const from = dragging.value;
		if (!list || from == null) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';

		// Hit-test the original grid slots, independent of the animated transforms.
		const bounds = list.getBoundingClientRect();
		const x = event.clientX - bounds.left + list.scrollLeft;
		const y = event.clientY - bounds.top + list.scrollTop;
		const slots = Array.from(list.children) as HTMLElement[];
		let nearestRow = Infinity;
		let nearestColumn = Infinity;
		let to = from;
		for (const [index, slot] of slots.entries()) {
			const dy = Math.abs(y - slot.offsetTop - slot.offsetHeight / 2);
			const dx = Math.abs(x - slot.offsetLeft - slot.offsetWidth / 2);
			if (dy < nearestRow || (dy === nearestRow && dx < nearestColumn)) {
				nearestRow = dy;
				nearestColumn = dx;
				to = index;
			}
		}
		if (to === target.value) return;
		target.value = to;
		const offsets: Record<number, string> = {};
		for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
			const dest = slots[i === from ? to : i + Math.sign(from - to)];
			offsets[i] = 'translate(' + (dest.offsetLeft - slots[i].offsetLeft) + 'px, ' + (dest.offsetTop - slots[i].offsetTop) + 'px)';
		}
		shifts.value = offsets;
	}

	function dropCards(event: DragEvent) {
		if (dragging.value == null) return;
		previewMove(event);
		const from = dragging.value;
		const to = target.value ?? from;
		clearDrag();
		if (from !== to) move(from, to);
	}

	return { animated, placeholder, shifts, startDrag, clearDrag, previewMove, dropCards };
}

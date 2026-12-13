/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { getHTMLElementOrNull } from '@/utility/get-dom-node-or-null.js';

type FocusTrapOptions = {
	zIndex: number;
	hasInteractionWithOtherFocusTrappedEls?: boolean;
};

const focusTrapElements = new Map<HTMLElement, FocusTrapOptions>();
const ignoreElements = [
	'script',
	'style',
];

function ignoresTrap(el: HTMLElement): boolean {
	return ignoreElements.includes(el.tagName.toLowerCase()) || (
		window.document.documentElement.dataset.campWindowChrome === 'true' &&
		el.hasAttribute('data-camp-window-titlebar')
	);
}

function containsFocusTrappedElements(el: HTMLElement): boolean {
	return Array.from(focusTrapElements.keys()).some((focusTrapElement) => {
		return el.contains(focusTrapElement);
	});
}

function getHighestZIndexElement(): (FocusTrapOptions & { el: HTMLElement }) | null {
	let highestZIndexElement: HTMLElement | null = null;
	let highestZIndex = -Infinity;

	focusTrapElements.forEach(({ zIndex }, el) => {
		if (zIndex > highestZIndex) {
			highestZIndex = zIndex;
			highestZIndexElement = el;
		}
	});

	return highestZIndexElement == null ? null : {
		el: highestZIndexElement,
		...focusTrapElements.get(highestZIndexElement)!,
	};
}

function releaseFocusTrap(el: HTMLElement, parent = false): void {
	if (!parent) focusTrapElements.delete(el);
	const highestZIndexElement = getHighestZIndexElement();
	if (el.inert === true) {
		el.inert = false;
	}

	if (el.parentElement != null && el !== window.document.body) {
		el.parentElement.childNodes.forEach((siblingNode) => {
			const siblingEl = getHTMLElementOrNull(siblingNode);
			if (!siblingEl) return;
			if (
				siblingEl !== el &&
				(
					highestZIndexElement == null ||
					siblingEl === highestZIndexElement.el ||
					siblingEl.contains(highestZIndexElement.el)
				)
			) {
				siblingEl.inert = false;
			} else if (
				highestZIndexElement != null &&
				siblingEl !== highestZIndexElement.el &&
				!siblingEl.contains(highestZIndexElement.el) &&
				!ignoresTrap(siblingEl)
			) {
				siblingEl.inert = true;
			} else {
				siblingEl.inert = false;
			}
		});
		releaseFocusTrap(el.parentElement, true);
	}

	// A higher overlay can leave a nested, still-open modal inert. Restore its
	// complete ancestor path once the released overlay's path has been reset.
	if (!parent && highestZIndexElement != null) applyFocusTrap(highestZIndexElement.el, highestZIndexElement.hasInteractionWithOtherFocusTrappedEls ?? false);
}

function applyFocusTrap(el: HTMLElement, hasInteractionWithOtherFocusTrappedEls: boolean): void {
	if (el.inert === true) {
		el.inert = false;
	}

	if (el.parentElement != null && el !== window.document.body) {
		el.parentElement.childNodes.forEach((siblingNode) => {
			const siblingEl = getHTMLElementOrNull(siblingNode);
			if (!siblingEl) return;
			if (
				siblingEl !== el &&
				(
					hasInteractionWithOtherFocusTrappedEls === false ||
					(!focusTrapElements.has(siblingEl) && !containsFocusTrappedElements(siblingEl))
				) &&
				!ignoresTrap(siblingEl)
			) {
				siblingEl.inert = true;
			}
		});
		applyFocusTrap(el.parentElement, hasInteractionWithOtherFocusTrappedEls);
	}
}

export function focusTrap(el: HTMLElement, { zIndex, hasInteractionWithOtherFocusTrappedEls = false }: FocusTrapOptions): { release: () => void; } {
	const highestZIndexElement = getHighestZIndexElement();

	focusTrapElements.set(el, { zIndex, hasInteractionWithOtherFocusTrappedEls });
	if (highestZIndexElement != null && zIndex < highestZIndexElement.zIndex) {
		applyFocusTrap(highestZIndexElement.el, highestZIndexElement.hasInteractionWithOtherFocusTrappedEls ?? false);
	} else {
		applyFocusTrap(el, hasInteractionWithOtherFocusTrappedEls);
	}

	return {
		release: () => {
			releaseFocusTrap(el);
		},
	};
}

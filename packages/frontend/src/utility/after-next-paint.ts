/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export function afterNextPaint(): Promise<void> {
	if (window.document.visibilityState !== 'visible') return Promise.resolve();

	return new Promise(resolve => {
		let frame = window.requestAnimationFrame(() => {
			frame = window.requestAnimationFrame(done);
		});
		const fallback = window.setTimeout(done, 100);

		function done() {
			window.clearTimeout(fallback);
			window.cancelAnimationFrame(frame);
			resolve();
		}
	});
}

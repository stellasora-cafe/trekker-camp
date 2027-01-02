/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { createApp } from 'vue';
import Share from '@/pages/user/game-profile-draw-share.vue';
import { drawPools, drawView } from '@/pages/user/game-profile-draws.js';
import { i18n } from '@/i18n.js';

vi.mock('@/components/MkModal.vue', () => ({
	default: { render(this: { $slots: { default: () => unknown } }) { return this.$slots.default(); } },
}));
vi.mock('@/store.js', () => ({ store: { s: { darkMode: false } } }));
vi.mock('@/pages/user/game-profile-draw-poster.js', async importOriginal => ({
	...await importOriginal<typeof import('@/pages/user/game-profile-draw-poster.js')>(),
	renderDrawCard: async () => new Blob(['png'], { type: 'image/png' }),
}));

const t = i18n.ts._gameProfile;
let unmount: () => void;

function mount(verify: () => Promise<boolean>) {
	const pools = drawPools({
		id: 'a'.repeat(32), active: true, primary: true, available: ['history'], region: 'cn',
		history: [{ gid: 10110, category: 1, time: 1768421401, ids: [110, 112] }],
	}, {});
	const app = createApp(Share, { view: drawView(pools[0], 5), pools, verify });
	app.mount(document.createElement('div'));
	unmount = () => app.unmount();
}

function button(text: string) {
	return Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)!;
}

afterEach(() => {
	unmount?.();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

test('denied preview never exposes an image', async () => {
	mount(async () => false);
	await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(t.changed));
	expect(document.querySelector('img')).toBeNull();
});

test('a denial during a preview change still invalidates the card', async () => {
	const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	const check = Promise.withResolvers<boolean>();
	const verify = vi.fn().mockResolvedValueOnce(true).mockReturnValue(check.promise);
	mount(verify);
	await vi.waitFor(() => expect(document.querySelector('img')).toBeTruthy());
	button(t.draws.saveImage).click();
	button(t.draws.saveImage).click();
	const old = document.querySelector('img')!.src;
	document.querySelector('input')!.click();
	await vi.waitFor(() => expect(document.querySelector('img')?.src).not.toBe(old));
	check.resolve(false);
	await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(t.changed));
	expect(verify).toHaveBeenCalledTimes(2);
	expect(click).not.toHaveBeenCalled();
	expect(document.querySelector('img')).toBeNull();
});

test('a fresh tap shares the verified PNG once, without another await', async () => {
	const share = vi.fn().mockResolvedValue(undefined);
	vi.stubGlobal('navigator', { share, canShare: () => true, userActivation: { isActive: false } });
	const verify = vi.fn().mockResolvedValue(true);
	mount(verify);
	await vi.waitFor(() => expect(document.querySelector('img')).toBeTruthy());
	button(i18n.ts.share).click();
	await vi.waitFor(() => expect(button(t.draws.confirmShare)).toBeTruthy());
	expect(share).not.toHaveBeenCalled();
	button(t.draws.confirmShare).click();
	expect(share).toHaveBeenCalledWith({ files: [expect.objectContaining({ type: 'image/png', name: 'trekker-camp-5-1.png' })] });
	expect(verify).toHaveBeenCalledTimes(2);
});

test('changing the image discards a pending confirmation', async () => {
	const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	vi.stubGlobal('navigator', { userActivation: { isActive: false } });
	const verify = vi.fn().mockResolvedValue(true);
	mount(verify);
	await vi.waitFor(() => expect(document.querySelector('img')).toBeTruthy());
	button(t.draws.saveImage).click();
	await vi.waitFor(() => expect(button(t.draws.confirmSave)).toBeTruthy());
	const old = document.querySelector('img')!.src;
	document.querySelector('input')!.click();
	await vi.waitFor(() => {
		expect(document.querySelector('img')!.src).not.toBe(old);
		expect(button(t.draws.confirmSave)).toBeUndefined();
	});
	button(t.draws.saveImage).click();
	expect(verify).toHaveBeenCalledTimes(3);
	expect(click).not.toHaveBeenCalled();
});

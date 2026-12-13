/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { nextTick } from 'vue';
import Room from '@/pages/chat/room.vue';
import Search from '@/pages/chat/room.search.vue';
import { ensureHeartlinkUnlocked } from '@/pages/chat/unlock-heartlink.js';
import { i18n } from '@/i18n.js';

const mocks = vi.hoisted(() => ({
	api: vi.fn(),
	popup: vi.fn(),
	channel: { on: vi.fn(), send: vi.fn(), dispose: vi.fn() },
	runtime: {
		state: { status: 'unlocked', hasPendingOnboarding: false },
		unlock: vi.fn(), decryptChatMessage: vi.fn(), decryptRoomInfo: vi.fn(),
		addEventListener: vi.fn(), removeEventListener: vi.fn(), call: vi.fn(),
	},
}));
vi.mock('@/i.js', () => ({ ensureSignin: () => ({ id: 'me', policies: { chatAvailability: 'available' } }) }));
vi.mock('@/os.js', () => ({ popupAsyncWithDialog: mocks.popup }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { animation: false } } }));
vi.mock('@/router.js', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/page.js', () => ({ definePage: vi.fn() }));
vi.mock('@/stream.js', () => ({ useStream: () => ({ useChannel: () => mocks.channel, on: vi.fn(), off: vi.fn() }) }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.api }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn() }));
vi.mock('@/utility/heartlink/runtime.js', () => ({ heartlinkRuntime: mocks.runtime }));
vi.mock('@/composables/use-mutation-observer.js', () => ({ useMutationObserver: vi.fn() }));
vi.mock('@/pages/chat/room.form.vue', () => ({ default: { template: '<div/>' } }));
vi.mock('@/pages/chat/room.info.vue', () => ({ default: { template: '<div/>' } }));
vi.mock('@/pages/chat/room.members.vue', () => ({ default: { template: '<div/>' } }));
vi.mock('@/pages/chat/XMessage.vue', () => ({ default: { props: ['message'], template: '<article>{{ message.text }}</article>' } }));
vi.mock('@/components/HeartlinkPinModal.vue', () => ({ default: { template: '<div/>' } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button><slot/></button>' } }));
vi.mock('@/components/MkInfo.vue', () => ({ default: { template: '<div><slot/></div>' } }));
vi.mock('@/components/MkInput.vue', () => ({ default: { template: '<input @input="$emit(\'update:modelValue\', $event.target.value)"/>' } }));
vi.mock('@/components/MkFoldableSection.vue', () => ({ default: { template: '<div><slot/></div>' } }));

const global = { stubs: { PageWithHeader: { template: '<div><slot/></div>' }, MkLoading: true, MkResult: true } };
const message = (id: string) => ({
	id, fromUserId: 'me', createdAt: '2026-12-01T10:00:00Z', reactions: [],
	encryptionVersion: 1, wire: 'encrypted', kind: 'message',
});

beforeEach(() => {
	vi.resetAllMocks();
	mocks.runtime.state.status = 'unlocked';
	mocks.runtime.unlock.mockResolvedValue(undefined);
	mocks.runtime.decryptRoomInfo.mockResolvedValue({ name: 'Camp' });
	mocks.api.mockResolvedValue([]);
});
afterEach(cleanup);

describe('Camp chat', () => {
	test.each([undefined, 1, 0])('routes searches for room protocol %s', async roomProtocolVersion => {
		mocks.runtime.call.mockResolvedValueOnce(new Uint8Array([1])).mockResolvedValueOnce(null).mockResolvedValueOnce([]);
		const view = render(Search, { props: { roomId: 'room', roomProtocolVersion }, global });
		await fireEvent.update(view.getByRole('searchbox'), '星塔');
		await fireEvent.click(view.getByRole('button'));
		if (roomProtocolVersion === 0) {
			expect(mocks.api).toHaveBeenCalledWith('chat/messages/search', { query: '星塔', roomId: 'room', limit: 30 });
			expect(mocks.runtime.call).not.toHaveBeenCalled();
		} else {
			await waitFor(() => expect(mocks.runtime.call).toHaveBeenCalledWith('search', [expect.any(String), '星塔']));
			expect(mocks.api).not.toHaveBeenCalled();
		}
	});

	test('keeps the stream order when decryption finishes out of order and respects deletions', async () => {
		const first = Promise.withResolvers<unknown>();
		const deleted = Promise.withResolvers<unknown>();
		const result = (text: string) => ({ text, verified: true, attachments: [] });
		mocks.api.mockResolvedValueOnce({ id: 'room', protocolVersion: 1 }).mockResolvedValueOnce([]);
		mocks.runtime.decryptChatMessage.mockReturnValueOnce(first.promise).mockResolvedValueOnce(result('second')).mockReturnValueOnce(deleted.promise);
		const view = render(Room, { props: { roomId: 'room' }, global });
		await waitFor(() => expect(mocks.channel.on).toHaveBeenCalledWith('message', expect.any(Function)));
		const handlers = Object.fromEntries(mocks.channel.on.mock.calls);
		handlers.message(message('01'));
		handlers.message(message('02'));
		handlers.message(message('03'));
		handlers.deleted('03');
		await view.findByText('second');
		first.resolve(result('first'));
		deleted.resolve(result('deleted'));
		await view.findByText('first');
		expect(view.getAllByRole('article').map(el => el.textContent)).toEqual(['first', 'second']);
		view.unmount();
		expect(mocks.channel.dispose).toHaveBeenCalledTimes(1);
	});

	test('uses the raw cursor when a whole page consists of tombstones', async () => {
		const hidden = Array.from({ length: 20 }, (_, i) => ({ ...message(String(30 - i)), wire: null }));
		mocks.api.mockResolvedValueOnce({ id: 'room', protocolVersion: 1 }).mockResolvedValueOnce(hidden)
			.mockResolvedValueOnce([message('10')]);
		mocks.runtime.decryptChatMessage.mockResolvedValue({ verified: true, text: 'older', attachments: [] });
		const view = render(Room, { props: { roomId: 'room' }, global });
		await fireEvent.click(await view.findByText(i18n.ts.loadMore));
		expect(mocks.api).toHaveBeenLastCalledWith('chat/messages/room-timeline', { roomId: 'room', limit: 30, untilId: '11' });
		await view.findByText('older');
		expect(view.queryByText(i18n.ts.loadMore)).toBeNull();
	});

	test('aborts joining when PIN entry is canceled and releases the dialog on close', async () => {
		mocks.runtime.state.status = 'setup';
		const dispose = vi.fn();
		mocks.popup.mockResolvedValue({ dispose });
		const pending = ensureHeartlinkUnlocked('me');
		await waitFor(() => expect(mocks.popup).toHaveBeenCalledTimes(1));
		const [, props, events] = mocks.popup.mock.calls[0];
		expect(props.mode).toBe('unlock');
		events.canceled();
		await expect(pending).resolves.toBe(false);
		events.closed();
		await nextTick();
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});

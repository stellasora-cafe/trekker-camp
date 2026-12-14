/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { nextTick } from 'vue';
import Room from '@/pages/chat/room.vue';
import Search from '@/pages/chat/room.search.vue';
import { ensureHeartlinkUnlocked, openHeartlinkDialog } from '@/utility/heartlink/access.js';
import { i18n } from '@/i18n.js';

const mocks = vi.hoisted(() => ({
	api: vi.fn(),
	popup: vi.fn(),
	streamOn: vi.fn(),
	channel: { on: vi.fn(), send: vi.fn(), dispose: vi.fn() },
	runtime: {
		state: { userId: 'me', status: 'unlocked', hasPendingOnboarding: false },
		accessMode: vi.fn(), preparePin: vi.fn(),
		unlock: vi.fn(), decryptChatMessage: vi.fn(), decryptRoomInfo: vi.fn(),
		addEventListener: vi.fn(), removeEventListener: vi.fn(), call: vi.fn(),
	},
}));
vi.mock('@/i.js', () => ({ ensureSignin: () => ({ id: 'me', policies: { chatAvailability: 'available' } }) }));
vi.mock('@/os.js', () => ({ popupAsyncWithDialog: mocks.popup }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { animation: false } } }));
vi.mock('@/router.js', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/page.js', () => ({ definePage: vi.fn() }));
vi.mock('@/stream.js', () => ({ useStream: () => ({ useChannel: () => mocks.channel, on: mocks.streamOn, off: vi.fn() }) }));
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
	mocks.runtime.accessMode.mockResolvedValue('unlocked');
	mocks.runtime.decryptRoomInfo.mockResolvedValue({ name: 'Camp' });
	mocks.api.mockResolvedValue([]);
});
afterEach(cleanup);

describe('Camp chat', () => {
	test.each([undefined, 1, 0])('routes searches for room protocol %s', async roomProtocolVersion => {
		mocks.runtime.call.mockResolvedValueOnce(new Uint8Array([1])).mockResolvedValueOnce({ next: null, incomplete: false }).mockResolvedValueOnce([]);
		const view = render(Search, { props: { roomId: 'room', roomProtocolVersion }, global });
		await fireEvent.update(view.getByRole('searchbox'), '星塔');
		await fireEvent.click(view.getByRole('button'));
		if (roomProtocolVersion === 0) {
			expect(mocks.api).toHaveBeenCalledWith('chat/messages/search', { query: '星塔', roomId: 'room', limit: 30 });
			expect(mocks.runtime.call).not.toHaveBeenCalled();
		} else {
			await waitFor(() => expect(mocks.runtime.call).toHaveBeenCalledWith('search', [expect.any(String), '星塔'], expect.objectContaining({ priority: 'background' })));
			expect(mocks.api).not.toHaveBeenCalled();
		}
	});

	test('indexes unseen encrypted conversations, deduplicates hits and hides messages when access changes', async () => {
		mocks.runtime.call.mockResolvedValueOnce({ next: 'cursor', incomplete: false })
			.mockResolvedValueOnce({ next: null, incomplete: false })
			.mockResolvedValueOnce([{ messageId: 'a' }, { messageId: 'a' }, { messageId: 'b' }]);
		mocks.api.mockImplementation(async (endpoint, { messageId }) => endpoint === 'heartlink/dm/plain-history' ? [] : messageId === 'b' ? Promise.reject({ code: 'NO_SUCH_MESSAGE' }) : message('a'));
		mocks.runtime.decryptChatMessage.mockResolvedValue({ verified: true, text: '隐藏的星塔记录', kind: 'message' });
		const view = render(Search, { global });
		await fireEvent.update(view.getByRole('searchbox'), '星塔');
		await fireEvent.click(view.getByRole('button'));
		await view.findByText('隐藏的星塔记录');
		expect(mocks.runtime.call.mock.calls.map(([method, args]) => [method, args])).toEqual([
			['syncSearchPage', [null, undefined, true]], ['syncSearchPage', [null, 'cursor', true]], ['search', [null, '星塔']],
		]);
		expect(mocks.api).toHaveBeenCalledTimes(3);
		expect(JSON.stringify(mocks.api.mock.calls)).not.toContain('星塔');
		mocks.runtime.state.status = 'locked';
		for (const [type, listener] of mocks.runtime.addEventListener.mock.calls) if (type === 'change') listener();
		await nextTick();
		expect(view.queryByText('隐藏的星塔记录')).toBeNull();
	});

	test('cancels indexing when the query changes and does not send private terms on failure', async () => {
		const slow = Promise.withResolvers<unknown>();
		mocks.runtime.call.mockReturnValueOnce(slow.promise);
		const view = render(Search, { global });
		await fireEvent.update(view.getByRole('searchbox'), '旧内容');
		await fireEvent.click(view.getByRole('button'));
		await waitFor(() => expect(mocks.runtime.call).toHaveBeenCalledOnce());
		await fireEvent.update(view.getByRole('searchbox'), '新内容');
		expect(mocks.runtime.call.mock.calls[0][2].signal.aborted).toBe(true);
		slow.resolve({ next: 'old', incomplete: false });
		mocks.runtime.call.mockRejectedValueOnce(new Error('NETWORK_ERROR')).mockResolvedValueOnce([]);
		await fireEvent.click(view.getByRole('button'));
		await view.findByText(i18n.ts._heartlink.searchIncomplete);
		expect(mocks.runtime.call.mock.calls.map(([method]) => method)).toEqual(['syncSearchPage', 'syncSearchPage', 'search']);
		expect(mocks.api.mock.calls.map(([method]) => method)).toEqual(['heartlink/dm/plain-history', 'heartlink/dm/plain-history']);
		expect(JSON.stringify(mocks.api.mock.calls)).not.toContain('内容');
	});

	test('shows one marker per direct message phase and never relabels requests after the reply', async () => {
		const plain = (id: string) => ({ ...message(id), fromUserId: 'peer', encryptionVersion: 0, text: 'request ' + id });
		mocks.api.mockImplementation(async endpoint => {
			if (endpoint === 'users/show') return { id: 'peer', canChat: true, host: null };
			if (endpoint === 'heartlink/dm/status') return { mode: 'reply' };
			return [plain('02'), plain('01')];
		});
		mocks.runtime.decryptChatMessage.mockResolvedValue({ verified: true, text: 'reply', attachments: [] });
		const view = render(Room, { props: { userId: 'peer' }, global });
		await view.findByText('request 01');
		expect(view.getAllByTestId('dm-plain')).toHaveLength(1);
		expect(view.queryByTestId('dm-encrypted')).toBeNull();
		const handlers = Object.fromEntries(mocks.channel.on.mock.calls);
		handlers.message(message('03'));
		handlers.message(message('04'));
		await waitFor(() => expect(view.getAllByText('reply')).toHaveLength(2));
		const rows = view.container.querySelectorAll('article, [data-testid^="dm-"]');
		expect([...rows].map(node => node.textContent?.trim())).toEqual([i18n.ts._heartlink.dmPlain, 'request 01', 'request 02', i18n.ts._heartlink.dmEncrypted, 'reply', 'reply']);
		handlers.deleted('03');
		await nextTick();
		expect(view.getAllByTestId('dm-encrypted')).toHaveLength(1);
	});

	test('reads and searches requests before setup with no keyword sent to the server', async () => {
		const item = { ...message('a'), text: '未读心链', fromUserId: 'peer', encryptionVersion: 0 };
		mocks.api.mockResolvedValueOnce([item]).mockResolvedValueOnce(item);
		const view = render(Search, { props: { userId: 'peer', dmMode: 'reply' }, global });
		await fireEvent.update(view.getByRole('searchbox'), '未读');
		await fireEvent.click(view.getByRole('button'));
		await view.findByText('未读心链');
		expect(mocks.runtime.accessMode).not.toHaveBeenCalled();
		expect(mocks.runtime.call).not.toHaveBeenCalled();
		expect(JSON.stringify(mocks.api.mock.calls)).not.toContain('未读');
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
		expect(mocks.channel.dispose).toHaveBeenCalledTimes(2);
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

	test('retains the older cursor after reconnecting to an initially empty room with 100 hidden records', async () => {
		const hidden = Array.from({ length: 100 }, (_, i) => ({ ...message(String(200 - i)), wire: null }));
		const room = { id: 'room', protocolVersion: 1 };
		mocks.api.mockResolvedValueOnce(room).mockResolvedValueOnce([]).mockResolvedValueOnce(room)
			.mockResolvedValueOnce(hidden).mockResolvedValueOnce([message('100')]);
		mocks.runtime.decryptChatMessage.mockResolvedValue({ verified: true, text: 'older', attachments: [] });
		const view = render(Room, { props: { roomId: 'room' }, global });
		await waitFor(() => expect(mocks.channel.on).toHaveBeenCalledWith('message', expect.any(Function)));
		await Object.fromEntries(mocks.streamOn.mock.calls)._reconnected_();
		await fireEvent.click(await view.findByText(i18n.ts.loadMore));
		expect(mocks.api).toHaveBeenLastCalledWith('chat/messages/room-timeline', { roomId: 'room', limit: 30, untilId: '101' });
		await view.findByText('older');
	});

	test('refreshes an open plain room when its encryption protocol changes', async () => {
		mocks.api.mockResolvedValueOnce({ id: 'room', protocolVersion: 0 }).mockResolvedValueOnce([])
			.mockResolvedValueOnce({ id: 'room', protocolVersion: 1 });
		render(Room, { props: { roomId: 'room' }, global });
		await waitFor(() => expect(mocks.channel.on).toHaveBeenCalledWith('accessChanged', expect.any(Function)));
		await Object.fromEntries(mocks.channel.on.mock.calls).accessChanged();
		expect(mocks.runtime.decryptRoomInfo).toHaveBeenCalledOnce();
	});

	test('releases the PIN dialog immediately on success and ignores a late transition callback', async () => {
		mocks.runtime.state.status = 'setup';
		mocks.runtime.accessMode.mockResolvedValue('unlock');
		const dispose = vi.fn();
		mocks.popup.mockResolvedValue({ dispose });
		const pending = ensureHeartlinkUnlocked('me');
		await waitFor(() => expect(mocks.popup).toHaveBeenCalledTimes(1));
		const [, , events] = mocks.popup.mock.calls[0];
		mocks.runtime.state.status = 'unlocked';
		events.done('unlock');
		await expect(pending).resolves.toBe(true);
		expect(dispose).toHaveBeenCalledOnce();
		events.closed();
		await nextTick();
		expect(dispose).toHaveBeenCalledOnce();
	});

	test('reports the completed recovery rather than an abandoned PIN rotation', async () => {
		mocks.popup.mockResolvedValue({ dispose: vi.fn() });
		const pending = openHeartlinkDialog('me', 'rotate');
		mocks.popup.mock.calls[0][2].done('unlock');
		await expect(pending).resolves.toBe('unlock');
	});

	test('aborts joining when PIN entry is canceled and releases the dialog on close', async () => {
		mocks.runtime.state.status = 'setup';
		mocks.runtime.accessMode.mockResolvedValue('unlock');
		const dispose = vi.fn();
		mocks.popup.mockResolvedValue({ dispose });
		const pending = ensureHeartlinkUnlocked('me');
		await waitFor(() => expect(mocks.popup).toHaveBeenCalledTimes(1));
		const [, props, events] = mocks.popup.mock.calls[0];
		expect(props.mode).toBe('unlock');
		expect(mocks.runtime.preparePin).toHaveBeenCalledWith('unlock');
		events.canceled();
		await expect(pending).resolves.toBe(false);
		events.closed();
		await nextTick();
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});

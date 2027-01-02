/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import Form from '@/pages/chat/room.form.vue';
import Search from '@/pages/chat/room.search.vue';
import { i18n } from '@/i18n.js';
import { discardLegacyChat } from '@/utility/discard-legacy-chat.js';

const api = vi.hoisted(() => vi.fn());
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: api }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/utility/drive.js', () => ({ selectFile: vi.fn() }));
vi.mock('@/utility/emoji-picker.js', () => ({ emojiPicker: {} }));
vi.mock('@/utility/autocomplete.js', () => ({ Autocomplete: class { detach() {} } }));
vi.mock('@/local-storage.js', () => ({ miLocalStorage: { getItem: vi.fn(), setItem: vi.fn() } }));
vi.mock('@/preferences.js', () => ({ prefer: { s: {} } }));
vi.mock('@/pages/chat/XMessage.vue', () => ({ default: { props: ['message'], template: '<article>{{ message.text }}</article>' } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button><slot/></button>' } }));
vi.mock('@/components/MkInput.vue', () => ({ default: { template: '<input @input="$emit(\'update:modelValue\', $event.target.value)"/>' } }));
vi.mock('@/components/MkFoldableSection.vue', () => ({ default: { template: '<div><slot/></div>' } }));

afterEach(() => {
	cleanup();
	api.mockReset();
	vi.unstubAllGlobals();
});

describe('Misskey chat', () => {
	test.each([
		{ props: { user: { id: 'peer' } as Misskey.entities.UserDetailed }, endpoint: 'chat/messages/create-to-user', target: { toUserId: 'peer' } },
		{ props: { room: { id: 'room' } as Misskey.entities.ChatRoom }, endpoint: 'chat/messages/create-to-room', target: { toRoomId: 'room' } },
	])('sends directly via $endpoint and clears the draft', async ({ props, endpoint, target }) => {
		api.mockResolvedValueOnce({ id: 'sent' });
		const view = render(Form, { props, global: { stubs: { MkLoading: true } } });
		const input = view.getByRole('textbox') as HTMLTextAreaElement;
		await fireEvent.update(input, '你好 🌟');
		await fireEvent.click(view.getByTitle(i18n.ts.send));
		expect(api).toHaveBeenCalledExactlyOnceWith(endpoint, { ...target, text: '你好 🌟', fileId: undefined });
		await waitFor(() => expect(input.value).toBe(''));
	});

	test.each([{ userId: 'peer' }, { roomId: 'room' }])('searches the selected conversation %o', async props => {
		api.mockResolvedValueOnce([{ id: 'one', text: '星塔旅人' }]);
		const view = render(Search, { props, global: { stubs: { MkResult: true } } });
		await fireEvent.update(view.getByRole('searchbox'), '星塔');
		await fireEvent.click(view.getByRole('button'));
		expect(api).toHaveBeenCalledExactlyOnceWith('chat/messages/search', { ...props, query: '星塔' });
		await view.findByText('星塔旅人');
	});
});

test('removes only the retired databases and pending wipes for this origin', async () => {
	const prefix = 'heartlink-v1:' + encodeURIComponent(window.location.origin) + ':';
	const names = [prefix + 'alice', prefix + 'bob', 'heartlink-v1:other:alice', 'keyval-store'];
	const deleteDatabase = vi.fn();
	vi.stubGlobal('indexedDB', { databases: async () => names.map(name => ({ name })), deleteDatabase });
	const marker = 'heartlink-pending-wipe:' + prefix + 'alice';
	const removeItem = vi.fn();
	vi.stubGlobal('localStorage', { [marker]: '1', account: 'keep', removeItem });
	await discardLegacyChat('alice');
	expect(deleteDatabase.mock.calls).toEqual([[names[0]], [names[1]]]);
	expect(removeItem).toHaveBeenCalledExactlyOnceWith(marker);
});

test('can discard the current account cache on browsers without database enumeration', async () => {
	const deleteDatabase = vi.fn();
	vi.stubGlobal('indexedDB', { deleteDatabase });
	await discardLegacyChat('alice');
	expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith('heartlink-v1:' + encodeURIComponent(window.location.origin) + ':alice');
});

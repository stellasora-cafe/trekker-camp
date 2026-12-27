/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import type { entities } from 'misskey-js';
import { host } from '@@/js/config.js';
import { acct, displayAcct, userPage } from '@@/js/user.js';
import MkAcct from '@/components/global/MkAcct.vue';
import MkMention from '@/components/MkMention.vue';
import MkSigninInput from '@/components/MkSignin.input.vue';
import MkSignupForm from '@/components/MkSignupDialog.form.vue';

vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/accounts.js', () => ({ login: vi.fn() }));
vi.mock('@/instance.js', () => ({ instance: { enableEmail: true }, fetchInstance: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/media-proxy.js', () => ({ getStaticImageUrl: (url: string) => url }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/components/MkInput.vue', () => ({ default: {
	props: ['modelValue'],
	template: '<label><slot name="prefix"/><input :value="modelValue"/><slot name="suffix"/></label>',
} }));
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button><slot/></button>' } }));
vi.mock('@/components/MkInfo.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkRadios.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkVerificationCode.vue', () => ({ default: { render: () => null } }));

afterEach(cleanup);

describe('account labels', () => {
	test.each([null, host, host.toUpperCase(), 'Remote.example'])('renders the correct account for %s', userHost => {
		const user = { username: 'Nova', host: userHost } as entities.UserLite;
		const label = userHost === 'Remote.example' ? 'Nova@Remote.example' : 'Nova';
		expect(displayAcct(user)).toBe(label);
		expect(render(MkAcct, { props: { user } }).container.textContent).toBe('@' + label);
		const identifier = userHost == null ? 'Nova' : 'Nova@' + userHost;
		expect(acct(user)).toBe(identifier);
		expect(userPage(user)).toBe('/@' + identifier);
	});

	test.each([host, host.toUpperCase(), 'remote.example'])('keeps the mention target intact for %s', userHost => {
		const view = render(MkMention, {
			props: { username: 'Nova', host: userHost },
			global: {
				components: { MkA: { props: ['to'], template: '<a :href="to"><slot/></a>' } },
				directives: { userPreview: {} },
			},
		});
		expect(view.container.textContent).toBe(userHost === 'remote.example' ? '@Nova@remote.example' : '@Nova');
		expect(view.container.querySelector('a')?.getAttribute('href')).toBe(userHost === host ? '/@Nova' : '/@Nova@' + userHost);
	});

	test('sign-in displays only a prefix and submits the original username', async () => {
		const view = render(MkSigninInput, { props: { initialUsername: 'Nova' } });
		expect(view.getByTestId('signin-username').textContent).toBe('@');
		await fireEvent.submit(view.container.querySelector('form')!);
		expect(view.emitted().usernameSubmitted).toEqual([['Nova']]);
	});

	test('sign-up displays only a prefix', () => {
		const view = render(MkSignupForm, { global: { directives: { tooltip: {} }, stubs: { MkLoading: true } } });
		expect(view.getByTestId('signup-username').textContent).toBe('@');
	});
});

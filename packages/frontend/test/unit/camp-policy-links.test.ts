/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { nextTick } from 'vue';
import SignupRules from '@/components/MkSignupDialog.rules.vue';
import CampAbout from '@/pages/about-camp.vue';
import OAuth from '@/pages/oauth.vue';
import { instance } from '@/instance.js';
import { i18n } from '@/i18n.js';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/os.js', () => ({ confirm }));
vi.mock('@/page.js', () => ({ definePage: vi.fn() }));
vi.mock('@/components/form/link.vue', () => ({ default: { template: '<span><slot/></span>' } }));
vi.mock('@/instance.js', async () => {
	const { reactive } = await import('vue');
	return { instance: reactive({ serverRules: [], tosUrl: null, privacyPolicyUrl: null }) };
});
vi.mock('@/components/MkAuthConfirm.vue', () => ({ default: { template: '<slot name="consentAdditionalInfo"/>' } }));
vi.mock('@/components/MkFolder.vue', () => ({ default: { template: '<section><slot name="label"/><slot/></section>' } }));
vi.mock('@/components/MkInfo.vue', () => ({ default: { template: '<aside><slot/></aside>' } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button><slot/></button>' } }));
vi.mock('@/components/MkSwitch.vue', () => ({ default: {
	props: ['modelValue'],
	emits: ['update:modelValue'],
	template: '<button @click="$emit(\'update:modelValue\', !modelValue)"><slot/></button>',
} }));

const terms = 'https://www.stellasora.cafe/trekker-camp/terms/';
const privacy = 'https://www.stellasora.cafe/trekker-camp/privacy/';
const contact = 'https://www.stellasora.cafe/contact/';

beforeEach(() => {
	confirm.mockReset().mockResolvedValue({ canceled: false });
	instance.tosUrl = null;
	instance.privacyPolicyUrl = null;
});

afterEach(() => {
	cleanup();
	document.head.querySelector('meta[name="misskey:oauth:scope"]')?.remove();
});

describe('camp policy links', () => {
	test('registration requires confirmation of the two official policies, separately from the signup notes', async () => {
		const view = render(SignupRules);
		expect(view.getByRole('link', { name: i18n.ts.termsOfService }).getAttribute('href')).toBe(terms);
		expect(view.getByRole('link', { name: i18n.ts.privacyPolicy }).getAttribute('href')).toBe(privacy);
		expect(view.queryByRole('link', { name: i18n.ts._aboutCamp.regulatoryContact })).toBeNull();
		const policies = view.getByTestId('signup-rules-policies-agree');
		const proceed = view.getByTestId('signup-rules-continue');
		await fireEvent.click(view.getByTestId('signup-rules-notes-agree'));
		expect(proceed.hasAttribute('disabled')).toBe(true);
		confirm.mockResolvedValueOnce({ canceled: true });
		await fireEvent.click(policies);
		expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining(i18n.ts.tosAndPrivacyPolicy) }));
		expect(proceed.hasAttribute('disabled')).toBe(true);
		await fireEvent.click(policies);
		expect(proceed.hasAttribute('disabled')).toBe(false);
		await fireEvent.click(policies);
		expect(proceed.hasAttribute('disabled')).toBe(true);
		await fireEvent.click(policies);
		await fireEvent.click(proceed);
		expect(view.emitted('done')).toHaveLength(1);
	});

	test('changing the configured documents invalidates a previous agreement', async () => {
		const view = render(SignupRules);
		await fireEvent.click(view.getByTestId('signup-rules-notes-agree'));
		await fireEvent.click(view.getByTestId('signup-rules-policies-agree'));
		expect(view.getByTestId('signup-rules-continue').hasAttribute('disabled')).toBe(false);
		instance.tosUrl = 'https://example.test/terms';
		await nextTick();
		expect(view.getByTestId('signup-rules-continue').hasAttribute('disabled')).toBe(true);
	});

	test('the about page honors each configured URL independently and leaves metadata untouched', async () => {
		instance.tosUrl = ' https://example.test/terms ';
		instance.privacyPolicyUrl = ' ';
		const view = render(CampAbout, { global: { stubs: { PageWithHeader: { template: '<main><slot/></main>' } } } });
		const links = () => [i18n.ts.termsOfService, i18n.ts.privacyPolicy, i18n.ts._aboutCamp.regulatoryContact]
			.map(name => view.getByRole('link', { name }).getAttribute('href'));
		const mail = view.getByRole('link', { name: i18n.ts._aboutCamp.regulatoryContact });
		expect(mail.getAttribute('href')).toBe(contact);
		expect(mail.getAttribute('rel')).toContain('noreferrer');
		expect(links()).toEqual(['https://example.test/terms', privacy, contact]);
		expect(instance.privacyPolicyUrl).toBe(' ');
		instance.tosUrl = '';
		instance.privacyPolicyUrl = 'https://example.test/privacy';
		await nextTick();
		expect(links()).toEqual([terms, 'https://example.test/privacy', contact]);
		instance.tosUrl = 'data:text/plain,invalid';
		instance.privacyPolicyUrl = '/local-privacy';
		await nextTick();
		expect(links()).toEqual([terms, new URL('/local-privacy', window.location.origin).href, contact]);
	});

	test.each(['read:game-profiles', 'write:game-profiles', 'read:account'])('OAuth details are scoped to game profile access (%s)', scope => {
		const meta = document.createElement('meta');
		meta.name = 'misskey:oauth:scope';
		meta.content = scope;
		document.head.append(meta);
		const view = render(OAuth, { global: { stubs: { PageWithAnimBg: { template: '<main><slot/></main>' } } } });
		const links = view.queryAllByRole('link');
		expect(links.map(link => link.getAttribute('href'))).toEqual(scope === 'read:account' ? [] : [terms, privacy]);
		for (const link of links) {
			expect(link.getAttribute('target')).toBe('_blank');
			expect(link.getAttribute('rel')).toContain('noreferrer');
		}
	});
});

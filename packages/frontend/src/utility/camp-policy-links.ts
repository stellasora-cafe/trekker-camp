/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed } from 'vue';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';

function policyUrl(value: string | null | undefined, fallback: string): string {
	if (!value?.trim()) return fallback;
	try {
		const url = new URL(value.trim(), window.location.origin);
		if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
	} catch {
		// Malformed URLs should not prevent registration.
	}
	return fallback;
}

// Keep configured URLs in the instance metadata untouched, including in the admin form.
export const campPolicyLinks = computed(() => [{
	key: 'terms',
	label: i18n.ts.termsOfService,
	icon: 'ti ti-license',
	href: policyUrl(instance.tosUrl, 'https://www.stellasora.cafe/trekker-camp/terms/'),
}, {
	key: 'privacy',
	label: i18n.ts.privacyPolicy,
	icon: 'ti ti-shield-lock',
	href: policyUrl(instance.privacyPolicyUrl, 'https://www.stellasora.cafe/trekker-camp/privacy/'),
}]);

// Contact is available on both public About pages, outside of consent flows.
export const campAboutLinks = computed(() => [...campPolicyLinks.value, {
	key: 'regulatoryContact',
	label: i18n.ts._aboutCamp.regulatoryContact,
	icon: 'ti ti-mail',
	href: 'https://www.stellasora.cafe/contact/',
}]);

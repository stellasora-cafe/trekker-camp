/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import globals from 'globals';
import shared from '../shared/eslint.config.js';

// eslint-disable-next-line import/no-default-export
export default [
	...shared,
	{ ignores: ['built/**', 'node_modules/**'] },
	{ files: ['test/**/*.mjs'], languageOptions: { globals: globals.node } },
];

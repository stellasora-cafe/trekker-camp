/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import shared from '../shared/eslint.config.js';
import globals from 'globals';

// eslint-disable-next-line import/no-default-export
export default [
	...shared,
	{ ignores: ['built/**', 'node_modules/**'] },
	{ files: ['build-wasm.mjs', 'test/**/*.mjs'], languageOptions: { globals: globals.node } },
];

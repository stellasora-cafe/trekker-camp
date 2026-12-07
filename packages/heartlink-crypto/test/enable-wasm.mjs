/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { initHeartlinkWasm } from '../built/index.js';

// Exercise the worker's non-native PIN path on hosts that provide native Argon2id.
Object.defineProperty(SubtleCrypto, 'supports', { value: () => false, configurable: true });
assert.equal(await initHeartlinkWasm(), true);

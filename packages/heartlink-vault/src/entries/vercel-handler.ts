/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { PostgresStore } from '../adapters/postgres.js';
import type { PostgresPool } from '../adapters/postgres.js';
import { nodeHandler, readConfig } from './config.js';
import type { VaultEnv } from './config.js';

export function createVercelVaultHandler(pool: PostgresPool, env: VaultEnv) {
	return nodeHandler(new PostgresStore(pool), readConfig(env, 'vercel'));
}

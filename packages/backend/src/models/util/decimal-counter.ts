/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Preserve the protocol's decimal JSON representation for both safe and wide int8 values.
export const decimalCounter = {
	to: (value: string | null) => value,
	from: (value: string | number | null) => value === null ? null : String(value),
};

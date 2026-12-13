/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EntityNotFoundError } from 'typeorm';
import { describe, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import type { ModuleRef } from '@nestjs/core';
import { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';

describe('Notification delivery', () => {
	const notification = { type: 'reaction', id: 'event', createdAt: new Date().toISOString(), noteId: 'post', notifierId: 'user', reaction: '⭐' } as const;

	function pack(error: Error, missingUser = false) {
		const modules = mockDeep<ModuleRef>();
		const missing = { pack: vi.fn().mockRejectedValue(error) };
		const present = { pack: vi.fn().mockResolvedValue({ id: 'present' }) };
		modules.get.mockReturnValueOnce(missingUser ? missing : present).mockReturnValueOnce(missingUser ? present : missing);
		const service = new NotificationEntityService(modules, mockDeep(), mockDeep(), mockDeep(), mockDeep());
		service.onModuleInit();
		return service.pack(notification, 'recipient', { checkValidNotifier: false });
	}

	test('drops an event whose note or sender was deleted before packing', async () => {
		await expect(pack(new EntityNotFoundError(MiNote, { id: notification.noteId }))).resolves.toBeNull();
		await expect(pack(new EntityNotFoundError(MiUser, { id: notification.notifierId }), true)).resolves.toBeNull();
	});

	test('propagates other database errors', async () => {
		const failure = new Error('database unavailable');
		await expect(pack(failure)).rejects.toBe(failure);
	});
});

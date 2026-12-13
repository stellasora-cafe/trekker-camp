/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Brackets, In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { RoleAssignmentsRepository, RolesRepository } from '@/models/_.js';
import type { MiUser } from '@/models/User.js';
import type { MiRole } from '@/models/Role.js';
import { bindThis } from '@/decorators.js';
import { DEFAULT_POLICIES } from '@/core/RoleService.js';
import { IdService } from '@/core/IdService.js';
import { Packed } from '@/misc/json-schema.js';

@Injectable()
export class RoleEntityService {
	constructor(
		@Inject(DI.rolesRepository)
		private rolesRepository: RolesRepository,

		@Inject(DI.roleAssignmentsRepository)
		private roleAssignmentsRepository: RoleAssignmentsRepository,

		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiRole['id'] | MiRole,
		me?: { id: MiUser['id'] } | null | undefined,
	): Promise<Packed<'Role'>> {
		const role = typeof src === 'object' ? src : await this.rolesRepository.findOneByOrFail({ id: src });

		const assignedCount = await this.roleAssignmentsRepository.createQueryBuilder('assign')
			.where('assign.roleId = :roleId', { roleId: role.id })
			.andWhere(new Brackets(qb => {
				qb
					.where('assign.expiresAt IS NULL')
					.orWhere('assign.expiresAt > :now', { now: new Date() });
			}))
			.getCount();

		return this.packRole(role, assignedCount);
	}

	private packRole(role: MiRole, assignedCount: number): Packed<'Role'> {
		const policies = { ...role.policies };
		for (const [k, v] of Object.entries(DEFAULT_POLICIES)) {
			if (policies[k] == null) policies[k] = {
				useDefault: true,
				priority: 0,
				value: v,
			};
		}

		return {
			id: role.id,
			createdAt: this.idService.parse(role.id).date.toISOString(),
			updatedAt: role.updatedAt.toISOString(),
			name: role.name,
			description: role.description,
			color: role.color,
			iconUrl: role.iconUrl,
			target: role.target,
			condFormula: role.condFormula,
			isPublic: role.isPublic,
			isAdministrator: role.isAdministrator,
			isModerator: role.isModerator,
			isExplorable: role.isExplorable,
			asBadge: role.asBadge,
			preserveAssignmentOnMoveAccount: role.preserveAssignmentOnMoveAccount,
			canEditMembersByModerator: role.canEditMembersByModerator,
			displayOrder: role.displayOrder,
			policies: policies,
			usersCount: assignedCount,
		};
	}

	@bindThis
	public async packMany(
		roles: (MiRole['id'] | MiRole)[],
		me: { id: MiUser['id'] },
	): Promise<Packed<'Role'>[]> {
		if (roles.length === 0) return [];
		const ids = roles.map(role => typeof role === 'string' ? role : role.id);
		const unloadedIds = roles.filter(role => typeof role === 'string');
		const [counts, loaded] = await Promise.all([
			this.roleAssignmentsRepository.createQueryBuilder('assign')
				.select('assign.roleId', 'roleId')
				.addSelect('COUNT(*)', 'count')
				.where('assign.roleId IN (:...ids)', { ids })
				.andWhere('(assign.expiresAt IS NULL OR assign.expiresAt > :now)', { now: new Date() })
				.groupBy('assign.roleId')
				.getRawMany<{ roleId: string; count: string }>(),
			unloadedIds.length > 0 ? this.rolesRepository.findBy({ id: In(unloadedIds) }) : [],
		]);
		const assignedCounts = new Map(counts.map(({ roleId, count }) => [roleId, Number(count)]));
		const loadedById = new Map(loaded.map(role => [role.id, role]));
		return await Promise.all(roles.map(role => {
			const entity = typeof role === 'string' ? loadedById.get(role) : role;
			return entity ? this.packRole(entity, assignedCounts.get(entity.id) ?? 0) : this.pack(role, me);
		}));
	}
}

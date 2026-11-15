import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { recordAuditEvents, userActor } from '../audit/audit-events';
import {
  effectivePermissions,
  ORG_ROLE_PERMISSIONS_SELECT,
} from '../permissions/effective-permissions';
import type { PermissionAction } from '../permissions/permission-catalogue';
import {
  applyRestrictions,
  restrictionProblem,
  type UserRestriction,
} from '../permissions/user-restrictions';
import { PrismaService } from '../prisma/prisma.service';
import type {
  SetUserRestrictionsDto,
  UserPermissionsResponse,
} from './dto/user-restriction.dto';
import { lockUser, userEvent } from './user-audit';

export const RESTRICTION_SELECT = {
  module: true,
  denyView: true,
  denyCreate: true,
  denyEdit: true,
  denyDelete: true,
  denyApprove: true,
  denyExport: true,
  maxScope: true,
} satisfies Prisma.UserPermissionRestrictionSelect;

type RestrictionRow = Prisma.UserPermissionRestrictionGetPayload<{
  select: typeof RESTRICTION_SELECT;
}>;

const FLAGS: [PermissionAction, keyof RestrictionRow][] = [
  ['view', 'denyView'],
  ['create', 'denyCreate'],
  ['edit', 'denyEdit'],
  ['delete', 'denyDelete'],
  ['approve', 'denyApprove'],
  ['export', 'denyExport'],
];

/** A restriction as stored and audited: its denied actions always listed. */
export type StoredRestriction = UserRestriction & { deny: string[] };

const asJson = (list: StoredRestriction[]): Prisma.InputJsonArray =>
  list.map((r) => ({ ...r, deny: [...r.deny] }));

export function toRestriction(row: RestrictionRow): StoredRestriction {
  return {
    module: row.module,
    deny: FLAGS.filter(([, flag]) => row[flag]).map(([action]) => action),
    ...(row.maxScope !== null ? { maxScope: row.maxScope } : {}),
  };
}

/**
 * Per-user restrictions (UPR-1, client Q23b): stored, validated and audited here, and shown with
 * the access they would leave. Nothing in authorization reads them yet; wiring them into the
 * resolver is a separate, approved change. A restriction can only take access away, so storing
 * one never widens anything.
 */
@Injectable()
export class UserRestrictionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
  ) {}

  async get(id: string): Promise<StoredRestriction[]> {
    await this.findLive(id);
    return this.read(this.prisma, id);
  }

  /** Replaces the user's restrictions with `dto`'s, as one audited change. */
  async set(
    id: string,
    dto: SetUserRestrictionsDto,
  ): Promise<StoredRestriction[]> {
    const actor = await this.currentUser.resolve();
    // An Admin restricting their own account could lock themselves out once restrictions apply.
    if (id === actor.id) {
      throw new BadRequestException('You cannot restrict your own account.');
    }
    const next: StoredRestriction[] = dto.restrictions.map((r) => ({
      module: r.module,
      deny: [...new Set(r.deny)],
      ...(r.maxScope !== undefined ? { maxScope: r.maxScope } : {}),
    }));
    const modules = next.map((r) => r.module);
    if (new Set(modules).size !== modules.length) {
      throw new BadRequestException('Each module can be restricted once.');
    }
    for (const restriction of next) {
      const problem = restrictionProblem(restriction);
      if (problem) throw new BadRequestException(problem);
      if (restriction.deny.length === 0 && restriction.maxScope === undefined) {
        throw new BadRequestException(
          `The ${restriction.module} restriction takes nothing away.`,
        );
      }
    }
    await this.findLive(id);

    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, id);
      const before = await this.read(tx, id);
      await tx.userPermissionRestriction.deleteMany({ where: { userId: id } });
      await tx.userPermissionRestriction.createMany({
        data: next.map((r) => ({
          userId: id,
          module: r.module,
          ...Object.fromEntries(
            FLAGS.map(([action, flag]) => [flag, r.deny.includes(action)]),
          ),
          maxScope: r.maxScope ?? null,
        })),
      });
      const after = await this.read(tx, id);
      if (!isDeepStrictEqual(before, after)) {
        await recordAuditEvents(tx, [
          userEvent(
            id,
            'PERMISSIONS_CHANGED',
            userActor(actor),
            'users.restrictions',
            {
              before: { restrictions: asJson(before) },
              after: { restrictions: asJson(after) },
            },
          ),
        ]);
      }
      return after;
    });
  }

  /** The member's role grants, restrictions and what they would leave; changes nothing. */
  async permissions(id: string): Promise<UserPermissionsResponse> {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: {
        role: true,
        orgRole: {
          select: {
            id: true,
            name: true,
            systemKey: true,
            ...ORG_ROLE_PERMISSIONS_SELECT,
          },
        },
        permissionRestrictions: {
          select: RESTRICTION_SELECT,
          orderBy: { module: 'asc' },
        },
      },
    });
    if (!user) throw new NotFoundException('Team member not found.');
    const roleGrants = effectivePermissions(user);
    const restrictions = user.permissionRestrictions.map(toRestriction);
    return {
      baseRole: user.role,
      role: user.orgRole
        ? {
            id: user.orgRole.id,
            name: user.orgRole.name,
            builtIn: user.orgRole.systemKey !== null,
          }
        : null,
      roleGrants,
      restrictions,
      effective: applyRestrictions(roleGrants, restrictions),
      restrictionsEnforced: false,
    };
  }

  private async read(
    client: Prisma.TransactionClient | PrismaService,
    id: string,
  ): Promise<StoredRestriction[]> {
    const rows = await client.userPermissionRestriction.findMany({
      where: { userId: id },
      select: RESTRICTION_SELECT,
      orderBy: { module: 'asc' },
    });
    return rows.map(toRestriction);
  }

  private async findLive(id: string): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('Team member not found.');
  }
}

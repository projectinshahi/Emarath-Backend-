import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import {
  AuditActor,
  recordAfterEffect,
  recordAuditEvents,
  userActor,
} from '../audit/audit-events';
import { DEFAULT_ROLE_PERMISSIONS } from '../permissions/default-role-permissions';
import {
  effectivePermissions,
  grantToRow,
  ROLE_PERMISSION_SELECT,
  rowToGrant,
} from '../permissions/effective-permissions';
import {
  grantProblem,
  ModuleGrant,
  PERMISSION_ACTIONS,
  PERMISSION_CATALOGUE,
  PermissionScope,
} from '../permissions/permission-catalogue';
import { openDecisions } from '../permissions/permission-holds';
import { PERMISSION_GUARD_ENFORCEMENT } from '../permissions/permissions.guard';
import { rolePermissionChangeEvent } from '../permissions/role-permissions';
import { SCOPE_WIDTH } from '../permissions/user-restrictions';
import { PrismaService } from '../prisma/prisma.service';
import type {
  RoleGrantCell,
  RolePermissionsResponse,
  SetRoleGrantsDto,
} from './dto/role-grants.dto';

const ROLE_SELECT = {
  id: true,
  name: true,
  baseRole: true,
  systemKey: true,
  permissions: { select: ROLE_PERMISSION_SELECT },
} satisfies Prisma.RoleSelect;

type RoleRow = Prisma.RoleGetPayload<{ select: typeof ROLE_SELECT }>;
type Refusal = 'BUILT_IN_ROLE' | 'ADMIN_ROLE';

const READ_ONLY: Record<Refusal, string> = {
  BUILT_IN_ROLE:
    "A built-in role's permissions can't be edited here yet: whether they come from code or stay editable is an open decision (ADR-0103).",
  ADMIN_ROLE:
    'Roles based on Admin keep full access (ADM-1), so their permissions are not edited per role.',
};

const inOrder = (actions: readonly string[]): string[] =>
  PERMISSION_ACTIONS.filter((a) => actions.includes(a));

function readOnly(role: {
  systemKey: string | null;
  baseRole: UserRole;
}): Refusal | null {
  if (role.systemKey !== null) return 'BUILT_IN_ROLE';
  if (role.baseRole === UserRole.SUPERADMIN) return 'ADMIN_ROLE';
  return null;
}

/**
 * A role's module permissions (B2A / ADR-0102): read for any role, written for custom roles only.
 * A custom role may hold at most its base role's code defaults (owner decision O4), never more,
 * and always at least one grant: with none stored, the resolver falls back to the base role's
 * defaults, which would silently widen a narrowed role. Grants are checked in `shadow` (logged,
 * not refused): the route role rules keep deciding access, so a save changes no one's access today.
 */
@Injectable()
export class RoleGrantsService {
  private readonly logger = new Logger(RoleGrantsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
  ) {}

  async get(id: string): Promise<RolePermissionsResponse> {
    return this.describe(await this.load(this.prisma, id));
  }

  async set(
    id: string,
    dto: SetRoleGrantsDto,
  ): Promise<RolePermissionsResponse> {
    const actor = userActor(await this.currentUser.resolve());
    const role = await this.load(this.prisma, id);
    const refusal = readOnly(role);
    if (refusal) return this.refuse(id, refusal, actor);
    const next = this.validate(role.baseRole, dto);

    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM roles WHERE id = ${id}::uuid FOR UPDATE`;
      // Re-read under the lock: a concurrent edit may have re-pointed the role's base role.
      const locked = await this.load(tx, id);
      if (readOnly(locked) || locked.baseRole !== role.baseRole) return null;
      const before = locked.permissions.map(rowToGrant);
      await tx.rolePermission.deleteMany({ where: { roleId: id } });
      await tx.rolePermission.createMany({
        data: next.map((grant) => ({ roleId: id, ...grantToRow(grant) })),
      });
      const event = rolePermissionChangeEvent(
        id,
        before,
        next,
        actor,
        'roles.permissions',
      );
      if (event) await recordAuditEvents(tx, [event]);
      return this.load(tx, id);
    });
    if (!saved) {
      throw new ConflictException(
        'This role changed while you were editing it. Reload and try again.',
      );
    }
    return this.describe(saved);
  }

  /** The grants to store, or a 400 naming the first problem. */
  private validate(baseRole: UserRole, dto: SetRoleGrantsDto): ModuleGrant[] {
    const grants = dto.grants.map((g) => ({
      module: g.module,
      actions: inOrder([...new Set(g.actions)]),
      scope: g.scope,
    }));
    const modules = grants.map((g) => g.module);
    if (new Set(modules).size !== modules.length) {
      throw new BadRequestException('Each module can be listed once.');
    }
    if (grants.length === 0) {
      throw new BadRequestException(
        "A role must keep at least one permission. With none, its members would fall back to the base role's full defaults.",
      );
    }
    const defaults = DEFAULT_ROLE_PERMISSIONS[baseRole] ?? [];
    for (const grant of grants) {
      const problem = grantProblem(grant);
      if (problem) throw new BadRequestException(problem);
      const cap = defaults.find((d) => d.module === grant.module);
      const label = PERMISSION_CATALOGUE.find(
        (e) => e.module === grant.module,
      )!.label;
      if (!cap) {
        throw new BadRequestException(
          `${label}: the base role grants nothing here, so a custom role can't either.`,
        );
      }
      const held: readonly string[] = cap.actions;
      const extra = grant.actions.filter((a) => !held.includes(a));
      if (extra.length > 0) {
        throw new BadRequestException(
          `${label}: ${extra.join(', ')} goes beyond the base role.`,
        );
      }
      if (
        SCOPE_WIDTH[grant.scope as PermissionScope] > SCOPE_WIDTH[cap.scope]
      ) {
        throw new BadRequestException(
          `${label}: the ${grant.scope} scope is wider than the base role's ${cap.scope}.`,
        );
      }
    }
    return grants as ModuleGrant[];
  }

  private async refuse(
    id: string,
    reason: Refusal,
    actor: AuditActor,
  ): Promise<never> {
    await recordAfterEffect(this.prisma, this.logger, {
      entityType: 'ROLE',
      entityId: id,
      leadId: null,
      action: 'UPDATE_BLOCKED',
      actor,
      source: 'roles.permissions',
      metadata: { reason },
    });
    throw new ConflictException(READ_ONLY[reason]);
  }

  private async load(
    client: Prisma.TransactionClient | PrismaService,
    id: string,
  ): Promise<RoleRow> {
    const role = await client.role.findFirst({
      where: { id, deletedAt: null },
      select: ROLE_SELECT,
    });
    if (!role) throw new NotFoundException('Role not found.');
    return role;
  }

  private describe(role: RoleRow): RolePermissionsResponse {
    const granted = effectivePermissions({
      role: role.baseRole,
      orgRole: {
        baseRole: role.baseRole,
        deletedAt: null,
        permissions: role.permissions,
      },
    });
    const defaults = DEFAULT_ROLE_PERMISSIONS[role.baseRole] ?? [];
    const cell = (
      grant: { actions: readonly string[]; scope: string } | undefined,
    ): RoleGrantCell | null =>
      grant ? { actions: inOrder(grant.actions), scope: grant.scope } : null;
    const refusal = readOnly(role);
    return {
      role: {
        id: role.id,
        name: role.name,
        builtIn: role.systemKey !== null,
        baseRole: role.baseRole,
      },
      source:
        role.permissions.length > 0 ? 'ROLE_GRANTS' : 'DEFAULTS_NO_GRANTS',
      editable: refusal === null,
      readOnlyReason: refusal ? READ_ONLY[refusal] : null,
      permissionEnforcement: PERMISSION_GUARD_ENFORCEMENT,
      modules: PERMISSION_CATALOGUE.map((entry) => ({
        module: entry.module,
        label: entry.label,
        inClientSpec: entry.inClientSpec,
        offeredActions: [...entry.actions],
        offeredScopes: [...entry.scopes],
        granted: cell(granted[entry.module]),
        baseDefault: cell(defaults.find((d) => d.module === entry.module)),
        openDecisions: openDecisions(role.baseRole, entry.module),
      })),
    };
  }
}

import { BadRequestException, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { Prisma, UserRole } from '../generated/prisma/client';
import { csvCell } from '../leads/export/leads-export.columns';
import {
  effectivePermissions,
  type EffectivePermissions,
  ORG_ROLE_PERMISSIONS_SELECT,
} from '../permissions/effective-permissions';
import { PERMISSION_CATALOGUE } from '../permissions/permission-catalogue';
import { openDecisions } from '../permissions/permission-holds';
import { PERMISSION_GUARD_ENFORCEMENT } from '../permissions/permissions.guard';
import { TARGET_ROLE_PERMISSIONS } from '../permissions/target-role-permissions';
import { applyRestrictions } from '../permissions/user-restrictions';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUTHORITATIVE_ACCESS_CONTROL,
  AccessGrant,
  AccessReviewFiltersDto,
  AccessReviewResponse,
  ListAccessReviewDto,
  MemberAccess,
  MemberModuleAccess,
  ModuleAccess,
  PermissionSource,
  RoleAccess,
} from './dto/access-review.dto';
import {
  RESTRICTION_SELECT,
  type StoredRestriction,
  toRestriction,
} from './user-restrictions.service';

const REVIEW_BATCH_SIZE = 500;
/** 20,000 members × 13 modules is 260,000 rows; a bigger file is refused, never cut short. */
export const MAX_REVIEW_MEMBERS = 20_000;
/** Roles are read whole; this only bounds the read. */
export const MAX_REVIEW_ROLES = 1000;

const ROLE_SELECT = {
  id: true,
  name: true,
  systemKey: true,
  ...ORG_ROLE_PERMISSIONS_SELECT,
} satisfies Prisma.RoleSelect;

/** Only what a review needs: no credential, contact detail or hash is ever read. */
const MEMBER_SELECT = {
  id: true,
  name: true,
  isActive: true,
  lastLoginAt: true,
  role: true,
  createdAt: true,
  orgRole: { select: ROLE_SELECT },
  permissionRestrictions: {
    select: RESTRICTION_SELECT,
    orderBy: { module: 'asc' },
  },
} satisfies Prisma.UserSelect;

type MemberRow = Prisma.UserGetPayload<{ select: typeof MEMBER_SELECT }>;
type RoleRow = Prisma.RoleGetPayload<{ select: typeof ROLE_SELECT }>;

/** Oldest account first: both keys never change, so keyset pages neither repeat nor skip. */
const MEMBER_ORDER: Prisma.UserOrderByWithRelationInput[] = [
  { createdAt: 'asc' },
  { id: 'asc' },
];

const SOURCE_LABELS: Record<PermissionSource, string> = {
  ROLE_GRANTS: "The role's stored grants",
  DEFAULTS_NO_ROLE: 'Base role defaults: no role assigned',
  DEFAULTS_ROLE_REMOVED: 'Base role defaults: the role was removed',
  DEFAULTS_BASE_ROLE_DIFFERS:
    "Base role defaults: the role's base role differs",
  DEFAULTS_NO_GRANTS: 'Base role defaults: the role has no stored grants',
};

/**
 * Which grants `effectivePermissions` uses for this account, by the same conditions in the same
 * order. The spec pins the two together.
 */
export function permissionSource(account: {
  role: UserRole;
  orgRole: {
    baseRole: UserRole;
    deletedAt: Date | null;
    permissions: readonly unknown[];
  } | null;
}): PermissionSource {
  const linked = account.orgRole;
  if (!linked) return 'DEFAULTS_NO_ROLE';
  if (linked.deletedAt !== null) return 'DEFAULTS_ROLE_REMOVED';
  if (linked.baseRole !== account.role) return 'DEFAULTS_BASE_ROLE_DIFFERS';
  if (linked.permissions.length === 0) return 'DEFAULTS_NO_GRANTS';
  return 'ROLE_GRANTS';
}

function grantOf(grants: EffectivePermissions, module: string): AccessGrant {
  const grant = grants[module as keyof EffectivePermissions];
  return {
    actions: grant ? [...grant.actions] : [],
    scope: grant?.scope ?? null,
  };
}

const sameGrant = (a: AccessGrant, b: AccessGrant): boolean =>
  a.scope === b.scope &&
  a.actions.length === b.actions.length &&
  a.actions.every((action) => b.actions.includes(action));

/**
 * Module by module, in catalogue order: the grant, what the module offers that it lacks, the
 * matrix's open parts, and the GRANT-SRC target where it differs. That target only ever replaces a
 * built-in role's grants or the base-role defaults (decision summary §4), never a custom role's.
 */
function modulesOf(
  baseRole: UserRole,
  grants: EffectivePermissions,
  proposalApplies: boolean,
): ModuleAccess[] {
  const target = Object.fromEntries(
    (TARGET_ROLE_PERMISSIONS[baseRole] ?? []).map((grant) => [
      grant.module,
      grant,
    ]),
  ) as EffectivePermissions;
  return PERMISSION_CATALOGUE.map((entry) => {
    const role = grantOf(grants, entry.module);
    const proposed = grantOf(target, entry.module);
    return {
      module: entry.module,
      moduleLabel: entry.label,
      roleConfigured: role,
      notGranted: entry.actions.filter((a) => !role.actions.includes(a)),
      openDecisions: openDecisions(baseRole, entry.module),
      proposed: proposalApplies && !sameGrant(role, proposed) ? proposed : null,
    };
  });
}

export function roleAccess(row: RoleRow): RoleAccess {
  const account = { role: row.baseRole, orgRole: row };
  const source = permissionSource(account);
  const builtIn = row.systemKey !== null;
  return {
    id: row.id,
    name: row.name,
    builtIn,
    baseRole: row.baseRole,
    status: 'LIVE',
    source,
    modules: modulesOf(
      row.baseRole,
      effectivePermissions(account),
      builtIn || source !== 'ROLE_GRANTS',
    ),
  };
}

/**
 * What the shadow permission check compares the member's requests with. The guards run session,
 * role rules, then the permission check: an inactive account has no session and the role rules
 * refuse MIS on every route (A1), so neither reaches it. Shadow mode only; the spec trips if the
 * mode changes, because the role rules then admit MIS where a route names it.
 */
function shadowBaseline(
  row: MemberRow,
  roleGrants: EffectivePermissions,
): { grants: EffectivePermissions; basis: string } {
  if (!row.isActive) {
    return {
      grants: {},
      basis:
        'None: the account is inactive, so no request reaches the shadow check',
    };
  }
  if (row.role === UserRole.MIS) {
    return {
      grants: {},
      basis:
        'None: the role rules refuse MIS on every route before the shadow check (A1)',
    };
  }
  return {
    grants: roleGrants,
    basis:
      'Compared with each request the role rules admit; a miss is logged, not refused. Restrictions are not part of it',
  };
}

export function memberAccess(row: MemberRow): MemberAccess {
  const source = permissionSource(row);
  const roleGrants = effectivePermissions(row);
  const restrictions: StoredRestriction[] =
    row.permissionRestrictions.map(toRestriction);
  const after = applyRestrictions(roleGrants, restrictions);
  const baseline = shadowBaseline(row, roleGrants);
  const builtIn = row.orgRole !== null && row.orgRole.systemKey !== null;
  return {
    id: row.id,
    name: row.name,
    status: row.isActive ? 'ACTIVE' : 'INACTIVE',
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    baseRole: row.role,
    role: row.orgRole
      ? {
          id: row.orgRole.id,
          name: row.orgRole.name,
          builtIn,
          status: row.orgRole.deletedAt === null ? 'LIVE' : 'REMOVED',
        }
      : null,
    source,
    shadowBaselineBasis: baseline.basis,
    modules: modulesOf(
      row.role,
      roleGrants,
      builtIn || source !== 'ROLE_GRANTS',
    ).map((module): MemberModuleAccess => {
      const restriction = restrictions.find((r) => r.module === module.module);
      return {
        ...module,
        storedRestriction: restriction
          ? {
              deny: [...restriction.deny],
              maxScope: restriction.maxScope ?? null,
            }
          : null,
        calculatedAfterRestrictions: grantOf(after, module.module),
        shadowBaseline: grantOf(baseline.grants, module.module),
      };
    }),
  };
}

export const ACCESS_REVIEW_COLUMNS = [
  'Record',
  'Role ID',
  'Role name',
  'Role type',
  'Role status',
  'Base role',
  'User ID',
  'User name',
  'User status',
  'Last sign-in (UTC)',
  'Permission source',
  'Module',
  'Module name',
  'Role-configured: actions',
  'Role-configured: scope (not enforced; data visibility follows the role rules)',
  'Role-configured: not granted',
  'Open decisions (HOLD)',
  'Proposed, not applied (GRANT-SRC)',
  'Stored restriction: denied actions (not enforced)',
  'Stored restriction: scope cap (not enforced)',
  'Calculated after restrictions: actions (NOT ENFORCED)',
  'Calculated after restrictions: scope (NOT ENFORCED)',
  'Permission baseline under shadow mode: actions',
  'Permission baseline under shadow mode: scope (not enforced)',
  'Permission baseline under shadow mode: basis',
  'Authoritative access control',
  'Restrictions enforced',
  'Scope enforced',
  'Permission enforcement',
] as const;

const actionList = (actions: readonly string[]): string => actions.join(', ');
const proposal = (grant: AccessGrant | null): string =>
  grant === null
    ? ''
    : grant.actions.length === 0
      ? 'Removed'
      : `${actionList(grant.actions)} · ${grant.scope}`;

function moduleCells(module: ModuleAccess): string[] {
  return [
    module.module,
    module.moduleLabel,
    actionList(module.roleConfigured.actions),
    module.roleConfigured.scope ?? '',
    actionList(module.notGranted),
    module.openDecisions ?? '',
    proposal(module.proposed),
  ];
}

const ENFORCEMENT_CELLS = [
  AUTHORITATIVE_ACCESS_CONTROL,
  'false',
  'false',
  PERMISSION_GUARD_ENFORCEMENT,
];

/** A role's rows, one per module, in `ACCESS_REVIEW_COLUMNS` order. */
export function roleCsvRows(role: RoleAccess): string[][] {
  return role.modules.map((module) => [
    'Role',
    role.id,
    role.name,
    role.builtIn ? 'Built-in' : 'Custom',
    'Live',
    role.baseRole,
    '',
    '',
    '',
    '',
    SOURCE_LABELS[role.source],
    ...moduleCells(module),
    ...Array<string>(7).fill(''),
    ...ENFORCEMENT_CELLS,
  ]);
}

/** A member's rows, one per module, in `ACCESS_REVIEW_COLUMNS` order. */
export function memberCsvRows(member: MemberAccess): string[][] {
  return member.modules.map((module) => [
    'User',
    member.role?.id ?? '',
    member.role?.name ?? '',
    member.role ? (member.role.builtIn ? 'Built-in' : 'Custom') : '',
    member.role ? (member.role.status === 'LIVE' ? 'Live' : 'Removed') : '',
    member.baseRole,
    member.id,
    member.name,
    member.status === 'ACTIVE' ? 'Active' : 'Inactive',
    member.lastLoginAt ?? '',
    SOURCE_LABELS[member.source],
    ...moduleCells(module),
    actionList(module.storedRestriction?.deny ?? []),
    module.storedRestriction?.maxScope ?? '',
    actionList(module.calculatedAfterRestrictions.actions),
    module.calculatedAfterRestrictions.scope ?? '',
    actionList(module.shadowBaseline.actions),
    module.shadowBaseline.scope ?? '',
    member.shadowBaselineBasis,
    ...ENFORCEMENT_CELLS,
  ]);
}

const csvLine = (cells: readonly string[]): string =>
  cells.map((cell) => csvCell(cell)).join(',') + '\r\n';

/**
 * The access review (client spec §4, Q38): every live role's configured permissions and every
 * member's role, stored restrictions, the calculated result and the shadow-mode baseline, module by
 * module. A read only: it changes no grant, restriction or enforcement setting. None of these is the
 * member's actual access: the role rules, workflow checks and role-based data scoping decide that,
 * and the review does not derive it from the catalogue.
 */
@Injectable()
export class AccessReviewService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListAccessReviewDto): Promise<AccessReviewResponse> {
    const where = this.memberWhere(query);
    const [roles, rows, total] = await Promise.all([
      this.roles(query),
      this.prisma.user.findMany({
        where,
        select: MEMBER_SELECT,
        orderBy: MEMBER_ORDER,
        skip: (query.page - 1) * query.size,
        take: query.size,
      }),
      this.prisma.user.count({ where }),
    ]);
    return {
      generatedAt: new Date().toISOString(),
      permissionEnforcement: PERMISSION_GUARD_ENFORCEMENT,
      restrictionsEnforced: false,
      scopeEnforced: false,
      authoritativeAccessControl: AUTHORITATIVE_ACCESS_CONTROL,
      roles: roles.map(roleAccess),
      members: {
        items: rows.map(memberAccess),
        total,
        page: query.page,
        size: query.size,
      },
    };
  }

  /**
   * The same review as CSV: the roles, then every member in batches by keyset. Refused (400)
   * before any byte is written when it would exceed `MAX_REVIEW_MEMBERS`. Resolves to the data
   * rows written, which the export's audit event records.
   */
  async exportCsv(
    query: AccessReviewFiltersDto,
    res: Response,
  ): Promise<number> {
    const where = this.memberWhere(query);
    const members = await this.prisma.user.count({ where });
    if (members > MAX_REVIEW_MEMBERS) {
      throw new BadRequestException(
        `The review would list ${members} members; filter it to ${MAX_REVIEW_MEMBERS} or fewer.`,
      );
    }
    const roles = (await this.roles(query)).map(roleAccess);
    const page = (after?: { createdAt: Date; id: string }) =>
      this.prisma.user.findMany({
        where: after
          ? {
              AND: [
                where,
                {
                  OR: [
                    { createdAt: { gt: after.createdAt } },
                    { createdAt: after.createdAt, id: { gt: after.id } },
                  ],
                },
              ],
            }
          : where,
        select: MEMBER_SELECT,
        orderBy: MEMBER_ORDER,
        take: REVIEW_BATCH_SIZE,
      });
    let rows = await page();

    res
      .status(200)
      .setHeader('Content-Type', 'text/csv; charset=utf-8')
      .setHeader(
        'Content-Disposition',
        `attachment; filename="${exportFilename()}"`,
      );
    let exported = 0;
    try {
      // A BOM so Excel opens the UTF-8 content (Arabic names) without mojibake.
      const head = roles.flatMap(roleCsvRows);
      res.write(
        '\uFEFF' + csvLine(ACCESS_REVIEW_COLUMNS) + head.map(csvLine).join(''),
      );
      exported += head.length;
      while (rows.length > 0) {
        const lines = rows.map(memberAccess).flatMap(memberCsvRows);
        res.write(lines.map(csvLine).join(''));
        exported += lines.length;
        if (rows.length < REVIEW_BATCH_SIZE) break;
        const last = rows[rows.length - 1];
        rows = await page({ createdAt: last.createdAt, id: last.id });
      }
    } catch (error) {
      // The headers are out, so the status can't change: abort the connection so the browser
      // fails the download instead of saving a truncated file.
      res.destroy(error instanceof Error ? error : undefined);
      throw error;
    }
    res.end();
    return exported;
  }

  private memberWhere(query: AccessReviewFiltersDto): Prisma.UserWhereInput {
    return {
      deletedAt: null,
      ...(query.status ? { isActive: query.status === 'active' } : {}),
      ...(query.roleId ? { roleId: query.roleId } : {}),
    };
  }

  private async roles(query: AccessReviewFiltersDto): Promise<RoleRow[]> {
    const rows = await this.prisma.role.findMany({
      where: { deletedAt: null, ...(query.roleId ? { id: query.roleId } : {}) },
      select: ROLE_SELECT,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: MAX_REVIEW_ROLES + 1,
    });
    if (rows.length > MAX_REVIEW_ROLES) {
      throw new BadRequestException(
        `More than ${MAX_REVIEW_ROLES} roles; filter the review to one role.`,
      );
    }
    return rows;
  }
}

/** `access-review-YYYYMMDD-HHmmss.csv`, in UTC like the times inside. */
function exportFilename(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `access-review-${stamp}.csv`;
}

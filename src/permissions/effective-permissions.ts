import { Prisma, UserRole } from '../generated/prisma/client';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import {
  grantProblem,
  ModuleGrant,
  PERMISSION_ACTIONS,
  PermissionAction,
  PermissionModule,
  PermissionScope,
} from './permission-catalogue';

/** What a caller may do, module by module. A module that is absent grants nothing. */
export type EffectivePermissions = Partial<
  Record<
    PermissionModule,
    { actions: readonly PermissionAction[]; scope: PermissionScope }
  >
>;

/** The columns a stored grant is read from. */
export const ROLE_PERMISSION_SELECT = {
  module: true,
  canView: true,
  canCreate: true,
  canEdit: true,
  canDelete: true,
  canApprove: true,
  canExport: true,
  scope: true,
} satisfies Prisma.RolePermissionSelect;

/** The account's named role as permission resolution needs it, read with the account itself. */
export const ORG_ROLE_PERMISSIONS_SELECT = {
  baseRole: true,
  deletedAt: true,
  permissions: { select: ROLE_PERMISSION_SELECT },
} satisfies Prisma.RoleSelect;

export type RolePermissionRow = Prisma.RolePermissionGetPayload<{
  select: typeof ROLE_PERMISSION_SELECT;
}>;

const FLAGS: Record<PermissionAction, keyof RolePermissionRow> = {
  view: 'canView',
  create: 'canCreate',
  edit: 'canEdit',
  delete: 'canDelete',
  approve: 'canApprove',
  export: 'canExport',
};

export function rowToGrant(row: RolePermissionRow): {
  module: string;
  actions: PermissionAction[];
  scope: string;
} {
  return {
    module: row.module,
    actions: PERMISSION_ACTIONS.filter((action) => row[FLAGS[action]] === true),
    scope: row.scope,
  };
}

/** The columns a grant is stored as. */
export function grantToRow(grant: ModuleGrant) {
  return {
    module: grant.module,
    canView: grant.actions.includes('view'),
    canCreate: grant.actions.includes('create'),
    canEdit: grant.actions.includes('edit'),
    canDelete: grant.actions.includes('delete'),
    canApprove: grant.actions.includes('approve'),
    canExport: grant.actions.includes('export'),
    scope: grant.scope,
  };
}

function toEffective(grants: readonly ModuleGrant[]): EffectivePermissions {
  return Object.fromEntries(
    grants.map((grant) => [
      grant.module,
      { actions: [...grant.actions], scope: grant.scope },
    ]),
  );
}

/**
 * The permissions an account holds (B2A / ADR-0102). Its named role's stored grants count only
 * while that link is sound: the role is live, still grants the account's internal role, and has
 * grants at all. Otherwise — no link (N1), a removed role, a role whose base role no longer
 * matches the account (I1), or a role created before its grants were — the account holds its
 * internal role's default permissions, which are exactly its access today. Authorization reads the
 * internal role, so this never grants what the role rules refuse. A stored grant the catalogue
 * rejects (a module from a newer release, a row edited by hand) is ignored, never trusted.
 */
export function effectivePermissions(account: {
  role: UserRole;
  orgRole?: {
    baseRole: UserRole;
    deletedAt: Date | null;
    permissions: readonly RolePermissionRow[];
  } | null;
}): EffectivePermissions {
  const linked = account.orgRole;
  if (
    linked &&
    linked.deletedAt === null &&
    linked.baseRole === account.role &&
    linked.permissions.length > 0
  ) {
    return toEffective(
      linked.permissions
        .map(rowToGrant)
        .filter((grant) => grantProblem(grant) === null) as ModuleGrant[],
    );
  }
  return toEffective(DEFAULT_ROLE_PERMISSIONS[account.role] ?? []);
}

export function hasPermission(
  permissions: EffectivePermissions | undefined,
  module: PermissionModule,
  action: PermissionAction,
): boolean {
  return permissions?.[module]?.actions.includes(action) ?? false;
}

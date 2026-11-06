import { Prisma, UserRole } from '../generated/prisma/client';
import type {
  AuditActor,
  AuditEventInput,
  AuditState,
} from '../audit/audit-events';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import {
  grantToRow,
  ROLE_PERMISSION_SELECT,
  rowToGrant,
} from './effective-permissions';

type Store = Pick<Prisma.TransactionClient, 'rolePermission'>;

/** A role's grants as its history records them: each module's actions and scope. */
function grantsState(
  grants: readonly {
    module: string;
    actions: readonly string[];
    scope: string;
  }[],
): AuditState {
  return Object.fromEntries(
    grants.map((grant) => [
      grant.module,
      { actions: [...grant.actions], scope: grant.scope },
    ]),
  );
}

/**
 * Replaces a role's stored grants with its base role's defaults (B2A / ADR-0102) — a new role, or
 * a custom role re-pointed while nobody held it — and returns the PERMISSIONS_CHANGED event: the
 * role, each module whose grant changed, before and after, by whom. Null when nothing changed.
 * The caller records it in the same transaction.
 */
export async function resetRolePermissions(
  tx: Store,
  roleId: string,
  baseRole: UserRole,
  actor: AuditActor,
  source: string,
): Promise<AuditEventInput | null> {
  const before = (
    await tx.rolePermission.findMany({
      where: { roleId },
      select: ROLE_PERMISSION_SELECT,
    })
  ).map(rowToGrant);
  const after = DEFAULT_ROLE_PERMISSIONS[baseRole];

  await tx.rolePermission.deleteMany({ where: { roleId } });
  if (after.length > 0) {
    await tx.rolePermission.createMany({
      data: after.map((grant) => ({ roleId, ...grantToRow(grant) })),
    });
  }
  return rolePermissionChangeEvent(roleId, before, after, actor, source);
}

/**
 * The audit event for a change to a role's grants: only the modules that changed, each with its
 * previous and new actions and scope (null where the module had, or now has, no grant).
 */
export function rolePermissionChangeEvent(
  roleId: string,
  before: readonly {
    module: string;
    actions: readonly string[];
    scope: string;
  }[],
  after: readonly {
    module: string;
    actions: readonly string[];
    scope: string;
  }[],
  actor: AuditActor,
  source: string,
): AuditEventInput | null {
  const was = grantsState(before);
  const now = grantsState(after);
  const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .filter(
      (module) => JSON.stringify(was[module]) !== JSON.stringify(now[module]),
    )
    .sort();
  if (changed.length === 0) return null;
  return {
    entityType: 'ROLE',
    entityId: roleId,
    leadId: null,
    action: 'PERMISSIONS_CHANGED',
    actor,
    source,
    before: Object.fromEntries(
      changed.map((module) => [module, was[module] ?? null]),
    ),
    after: Object.fromEntries(
      changed.map((module) => [module, now[module] ?? null]),
    ),
  };
}

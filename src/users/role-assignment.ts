import { UserRole } from '../generated/prisma/client';

/**
 * Roles that exist but may not be given to an account yet (RA-1, owner approval 2026-11-12).
 * A held role stays listed, and every account that already holds it keeps it: only a new
 * assignment is refused. Each hold is lifted by a reviewed change that deletes its line, once
 * the owner approves the release.
 *
 * - MIS: until MIS activation is explicitly approved (MIS-PICK, ADR-0102 A1). It covers every
 *   MIS-based role, custom ones included, and does not follow the permission mode on its own.
 * - BDM: until the Sales Manager mapping and the BDM implementation are approved (client Q1,
 *   BDM-IMPL, BDM-HOLD). The built-in will be found by its system key; it does not exist yet.
 */
export type RoleHoldReason = 'MIS_NOT_ACTIVATED' | 'BDM_NOT_RELEASED';

export const BDM_SYSTEM_KEY = 'BDM';

export function roleHold(role: {
  baseRole: UserRole;
  systemKey: string | null;
}): RoleHoldReason | null {
  if (role.baseRole === UserRole.MIS) return 'MIS_NOT_ACTIVATED';
  if (role.systemKey === BDM_SYSTEM_KEY) return 'BDM_NOT_RELEASED';
  return null;
}

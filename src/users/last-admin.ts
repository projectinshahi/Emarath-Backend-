import { Prisma, UserRole } from '../generated/prisma/client';

/**
 * Last-admin protection (LA-1, owner decision 2026-11-10, approved for build 2026-11-12): at
 * least one active Admin always remains, so the organisation never loses the only accounts that
 * administer users.
 *
 * One change at a time this already holds, because an Admin cannot deactivate, demote or delete
 * their own account. The danger is two Admins removing each other at the same moment: each
 * request passed authentication while both were active. So every change that can remove an Admin
 * takes one transaction-level lock first, before the team lock and the account's row lock, then
 * re-reads the target under it and counts the Admins that would remain.
 */

/** Distinct from the team lock (`TEAMS_LOCK_KEY`, 7_201_100, in team-label.ts). */
const ADMIN_CHANGES_LOCK_KEY = 7_201_200;

export const LAST_ADMIN_MESSAGE = 'At least one active Admin must remain.';

/**
 * An account that administers users: an Admin-based role, active and not deleted. Invitations,
 * lockout and per-user restrictions do not exist yet; once one does, an account it disables must
 * be left out here.
 */
const ACTIVE_ADMIN = {
  role: UserRole.SUPERADMIN,
  isActive: true,
  deletedAt: null,
} satisfies Prisma.UserWhereInput;

/**
 * Serialises every change that can remove an Admin until its transaction ends.
 * ponytail: one key for every such change (rare admin actions); per-target keys if it ever queues.
 */
export async function lockAdminChanges(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_CHANGES_LOCK_KEY})`;
}

/**
 * Whether `id` is an active Admin with no other active Admin beside it. Called under
 * `lockAdminChanges`, in the transaction about to remove it.
 */
export async function isLastActiveAdmin(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<boolean> {
  const target = await tx.user.findFirst({
    where: { id, ...ACTIVE_ADMIN },
    select: { id: true },
  });
  if (!target) return false;
  const others = await tx.user.count({
    where: { ...ACTIVE_ADMIN, id: { not: id } },
  });
  return others === 0;
}

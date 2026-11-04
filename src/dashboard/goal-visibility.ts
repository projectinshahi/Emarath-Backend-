import { UserRole } from '../generated/prisma/client';
import { CurrentUser } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { targetMembersWhere } from './team-revenue.service';

/**
 * Of the given people, those whose monthly goal the caller may see a figure derived from (a
 * "% of target", a team's target).
 *
 * A sales agent or manager sees such figures only for the members whose goals make up their own
 * target (`targetMembersWhere` — the rule Team Revenue, the Revenue Report and Sales Pipeline
 * Analysis already apply). A co-assignee from outside that set keeps their counts, which describe
 * leads in the caller's scope, but a percentage of their goal would reveal the goal itself.
 * Admin, Customer Service and Marketing are unchanged pending the ADR-0030 §2.2 visibility
 * decision, so `null` means "no restriction".
 */
export async function goalVisibleUserIds(
  prisma: PrismaService,
  user: CurrentUser,
  ids: string[],
): Promise<Set<string> | null> {
  if (
    user.role !== UserRole.SALES_AGENT &&
    user.role !== UserRole.SALES_MANAGER
  ) {
    return null;
  }
  if (ids.length === 0) return new Set();
  const visible = await prisma.user.findMany({
    where: { AND: [targetMembersWhere(user), { id: { in: ids } }] },
    select: { id: true },
  });
  return new Set(visible.map((member) => member.id));
}

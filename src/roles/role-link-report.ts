import { Prisma, UserRole } from '../generated/prisma/client';
import { isOperationalRole } from '../auth/role-groups';
import { deniedPipelines } from '../pipelines/pipeline-access';

type ReportClient = Pick<
  Prisma.TransactionClient,
  'user' | 'role' | 'pipeline' | 'pipelinePermission'
>;

/** A live account with no named role, and what filling that link in would change (N1). */
export interface MissingRoleLink {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  /** The built-in role for their internal role: what a fill-in would point them at. */
  possibleRole: { id: string; name: string } | null;
  /** Which leads' pipelines decide their access: all of them, the open ones, or none at all. */
  leadAccess: 'ALL (administrator)' | 'PIPELINES' | 'NONE (operational role)';
  openNow: string[];
  /** Specific pipelines a ROLE grant to `possibleRole` would open: the access-widening part. */
  wouldOpen: string[];
}

/** A live account whose internal role differs from its named role's base role (ADR-0101). */
export interface RoleMismatch {
  userId: string;
  name: string;
  role: UserRole;
  roleName: string;
  roleBaseRole: UserRole;
  roleDeleted: boolean;
}

export interface RoleLinkReport {
  missingLinks: MissingRoleLink[];
  mismatches: RoleMismatch[];
  /** Built-in keys no role carries, for example a built-in renamed and re-based before ADR-0101. */
  builtInKeysMissing: UserRole[];
}

/**
 * The N1 dry run (USER-MANAGEMENT audit 2026-11-05, Phase B1): reads only. A pipeline ROLE grant
 * counts through `User.roleId` (ADR-0093), so an account without one never receives it; pointing
 * that account at its built-in role would open every Specific pipeline granted to that role. This
 * lists, per account, what is open now and what would open, so the owner can approve or skip
 * each fill-in. Nothing here writes; the script runs it in a READ ONLY transaction.
 */
export async function buildRoleLinkReport(
  client: ReportClient,
): Promise<RoleLinkReport> {
  const [users, builtIns, pipelines] = await Promise.all([
    client.user.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        roleId: true,
        orgRole: { select: { name: true, baseRole: true, deletedAt: true } },
      },
      orderBy: { email: 'asc' },
    }),
    client.role.findMany({
      where: { systemKey: { not: null }, deletedAt: null },
      select: { id: true, name: true, systemKey: true },
    }),
    client.pipeline.findMany({
      select: { name: true },
      orderBy: { name: 'asc' },
    }),
  ]);
  const allPipelines = pipelines.map((pipeline) => pipeline.name);
  const builtInFor = new Map(builtIns.map((role) => [role.systemKey, role]));

  const missingLinks: MissingRoleLink[] = [];
  for (const user of users.filter((row) => row.roleId === null)) {
    const candidate = builtInFor.get(user.role) ?? null;
    const base = {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
      possibleRole: candidate && { id: candidate.id, name: candidate.name },
    };

    if (user.role === UserRole.SUPERADMIN || isOperationalRole(user.role)) {
      missingLinks.push({
        ...base,
        leadAccess:
          user.role === UserRole.SUPERADMIN
            ? 'ALL (administrator)'
            : 'NONE (operational role)',
        openNow: user.role === UserRole.SUPERADMIN ? allPipelines : [],
        wouldOpen: [],
      });
      continue;
    }

    const denied = await deniedPipelines(client, user.id);
    const granted = candidate
      ? await client.pipelinePermission.findMany({
          where: { permissionType: 'ROLE', roleId: candidate.id },
          select: { pipeline: { select: { name: true } } },
        })
      : [];
    const grantedNames = new Set(granted.map((row) => row.pipeline.name));
    missingLinks.push({
      ...base,
      leadAccess: 'PIPELINES',
      openNow: allPipelines.filter((name) => !denied.includes(name)),
      wouldOpen: denied.filter((name) => grantedNames.has(name)).sort(),
    });
  }

  const mismatches: RoleMismatch[] = users.flatMap((user) =>
    user.orgRole &&
    (user.orgRole.baseRole !== user.role || user.orgRole.deletedAt !== null)
      ? [
          {
            userId: user.id,
            name: user.name,
            role: user.role,
            roleName: user.orgRole.name,
            roleBaseRole: user.orgRole.baseRole,
            roleDeleted: user.orgRole.deletedAt !== null,
          },
        ]
      : [],
  );

  const keyed = await client.role.findMany({
    where: { systemKey: { not: null } },
    select: { systemKey: true },
  });
  const present = new Set(keyed.map((row) => row.systemKey));
  const builtInKeysMissing = Object.values(UserRole).filter(
    (key) => !present.has(key),
  );

  return { missingLinks, mismatches, builtInKeysMissing };
}

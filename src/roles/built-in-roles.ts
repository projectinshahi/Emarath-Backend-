import { Prisma, UserRole } from '../generated/prisma/client';

/**
 * The built-in roles (ADR-0055, ADR-0101): one per internal role, the AUTH-01.1 user types and the
 * post-sale roles. Each is found by `Role.systemKey` — the internal role it stands for — never by
 * its name, so an admin may rename one ("Sales Manager" → "BDM") without a re-seed bringing the
 * old name back as a second role. A built-in keeps its base role and cannot be deleted
 * (RolesService); its name, parent and position are the admin's.
 *
 * QC sits under the Logistics Manager when it is first created (client clarification Q1,
 * 2026-10-01); an admin's later re-parenting is left alone.
 */
export const BUILT_IN_ROLES: readonly {
  key: UserRole;
  name: string;
  parentKey?: UserRole;
}[] = [
  { key: UserRole.SUPERADMIN, name: 'Account Holder' },
  { key: UserRole.SALES_MANAGER, name: 'Sales Manager' },
  { key: UserRole.SALES_AGENT, name: 'Sales Agent' },
  { key: UserRole.CUSTOMER_SERVICE_AGENT, name: 'Customer Service' },
  { key: UserRole.MARKETING_ANALYST, name: 'Marketing Analyst' },
  { key: UserRole.LOGISTICS_MANAGER, name: 'Logistics Manager' },
  { key: UserRole.LOGISTICS_EXECUTIVE, name: 'Logistics Executive' },
  { key: UserRole.ACCOUNTS_EXECUTIVE, name: 'Accounts Executive' },
  {
    key: UserRole.QC,
    name: 'QC',
    parentKey: UserRole.LOGISTICS_MANAGER,
  },
];

export interface BuiltInSeedResult {
  created: string[];
  /** Already present under its key: left exactly as it is, removed ones included. */
  kept: string[];
  /** Not created because another role already holds the name; that role is left untouched. */
  skipped: string[];
}

/**
 * Creates each missing built-in role and changes nothing else. A built-in found by its key keeps
 * its id, name, base role, parent, position and deletion state, so its members and the admin's
 * hierarchy survive any number of runs. A name already taken by a role without the key (a custom
 * role, or a built-in re-based before ADR-0101) is reported, never adopted or altered — the
 * unique name would refuse a duplicate anyway.
 */
export async function seedBuiltInRoles(
  client: Pick<Prisma.TransactionClient, 'role'>,
): Promise<BuiltInSeedResult> {
  const result: BuiltInSeedResult = { created: [], kept: [], skipped: [] };

  for (const role of BUILT_IN_ROLES) {
    const existing = await client.role.findUnique({
      where: { systemKey: role.key },
      select: { id: true },
    });
    if (existing) {
      result.kept.push(role.key);
      continue;
    }

    const clash = await client.role.findUnique({
      where: { name: role.name },
      select: { id: true },
    });
    if (clash) {
      result.skipped.push(role.key);
      continue;
    }

    // A removed parent is never given a live child.
    const parent = role.parentKey
      ? await client.role.findFirst({
          where: { systemKey: role.parentKey, deletedAt: null },
          select: { id: true },
        })
      : null;
    await client.role.create({
      data: {
        name: role.name,
        baseRole: role.key,
        systemKey: role.key,
        parentId: parent?.id ?? null,
      },
      select: { id: true },
    });
    result.created.push(role.key);
  }

  return result;
}

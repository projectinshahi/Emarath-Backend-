import { Prisma, UserRole } from '../generated/prisma/client';
import { BUILT_IN_ROLES, seedBuiltInRoles } from './built-in-roles';

interface Row {
  id: string;
  name: string;
  baseRole: UserRole;
  systemKey: string | null;
  parentId: string | null;
  deletedAt: Date | null;
}

/** The `roles` table as the seed sees it: unique name and key, nothing else. */
function fakeRoles(initial: Row[] = []) {
  const rows = initial.map((row) => ({ ...row }));
  let next = 0;
  const match = (where: Partial<Row>) =>
    rows.find((row) =>
      Object.entries(where).every(
        ([key, value]) => row[key as keyof Row] === value,
      ),
    ) ?? null;
  const role = {
    findUnique: jest.fn(({ where }: { where: Partial<Row> }) =>
      Promise.resolve(match(where)),
    ),
    findFirst: jest.fn(({ where }: { where: Partial<Row> }) =>
      Promise.resolve(match(where)),
    ),
    create: jest.fn(({ data }: { data: Omit<Row, 'id' | 'deletedAt'> }) => {
      if (rows.some((row) => row.name === data.name)) {
        return Promise.reject(new Error('unique name'));
      }
      const row = { id: `new-${(next += 1)}`, deletedAt: null, ...data };
      rows.push(row);
      return Promise.resolve({ id: row.id });
    }),
  };
  // The grants the seed writes for a role it creates (ADR-0102).
  const grants: { roleId: string; module: string; canView: boolean }[] = [];
  const rolePermission = {
    createMany: jest.fn(({ data }: { data: typeof grants }) => {
      grants.push(...data);
      return Promise.resolve({ count: data.length });
    }),
  };
  const client = { role, rolePermission } as unknown as Pick<
    Prisma.TransactionClient,
    'role' | 'rolePermission'
  >;
  return { client, rows, role, grants };
}

const snapshot = (rows: Row[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));

describe('seedBuiltInRoles (ADR-0101)', () => {
  it('creates every built-in with its key on an empty table, QC under the Logistics Manager', async () => {
    const { client, rows } = fakeRoles();

    const result = await seedBuiltInRoles(client);

    expect(result.created).toHaveLength(BUILT_IN_ROLES.length);
    expect(rows.map((row) => [row.name, row.systemKey, row.baseRole])).toEqual(
      BUILT_IN_ROLES.map((role) => [role.name, role.key, role.key]),
    );
    const manager = rows.find((row) => row.systemKey === 'LOGISTICS_MANAGER');
    expect(rows.find((row) => row.systemKey === 'QC')?.parentId).toBe(
      manager?.id,
    );
  });

  it('changes nothing on a second and third run: same ids, no duplicates', async () => {
    const { client, rows, role } = fakeRoles();
    await seedBuiltInRoles(client);
    const first = snapshot(rows);

    const second = await seedBuiltInRoles(client);
    const third = await seedBuiltInRoles(client);

    expect(second.created).toEqual([]);
    expect(third.created).toEqual([]);
    expect(second.kept).toHaveLength(BUILT_IN_ROLES.length);
    expect(snapshot(rows)).toEqual(first);
    expect(role.create).toHaveBeenCalledTimes(BUILT_IN_ROLES.length);
  });

  it('keeps a renamed, moved or removed built-in exactly as it is, and never re-creates its old name', async () => {
    const { client, rows } = fakeRoles();
    await seedBuiltInRoles(client);
    const manager = rows.find((row) => row.systemKey === 'SALES_MANAGER')!;
    manager.name = 'BDM';
    const qc = rows.find((row) => row.systemKey === 'QC')!;
    qc.parentId = null;
    const marketing = rows.find(
      (row) => row.systemKey === 'MARKETING_ANALYST',
    )!;
    marketing.deletedAt = new Date('2026-11-01T00:00:00Z');
    const before = snapshot(rows);

    const result = await seedBuiltInRoles(client);

    expect(result.created).toEqual([]);
    expect(snapshot(rows)).toEqual(before);
    expect(rows.some((row) => row.name === 'Sales Manager')).toBe(false);
  });

  it('leaves a custom role holding a built-in name untouched and reports the built-in as skipped', async () => {
    const custom: Row = {
      id: 'custom-qc',
      name: 'QC',
      baseRole: UserRole.SALES_AGENT,
      systemKey: null,
      parentId: null,
      deletedAt: null,
    };
    const { client, rows } = fakeRoles([custom]);

    const result = await seedBuiltInRoles(client);

    expect(result.skipped).toEqual(['QC']);
    expect(rows.find((row) => row.id === 'custom-qc')).toEqual(custom);
    expect(rows.filter((row) => row.name === 'QC')).toHaveLength(1);
    expect(result.created).toHaveLength(BUILT_IN_ROLES.length - 1);
  });

  it('never hangs a new QC under a removed Logistics Manager', async () => {
    const { client, rows } = fakeRoles([
      {
        id: 'lm',
        name: 'Logistics Manager',
        baseRole: UserRole.LOGISTICS_MANAGER,
        systemKey: 'LOGISTICS_MANAGER',
        parentId: null,
        deletedAt: new Date('2026-11-01T00:00:00Z'),
      },
    ]);

    await seedBuiltInRoles(client);

    expect(rows.find((row) => row.systemKey === 'QC')?.parentId).toBeNull();
  });
});

describe('seedBuiltInRoles — MIS and default grants (ADR-0102)', () => {
  it('creates the MIS built-in under its key, holding its read-only column (R1)', async () => {
    const { client, rows, grants } = fakeRoles();

    await seedBuiltInRoles(client);

    const mis = rows.find((row) => row.systemKey === 'MIS');
    expect(mis).toMatchObject({
      name: 'MIS',
      baseRole: UserRole.MIS,
      parentId: null,
    });
    const held = grants.filter((grant) => grant.roleId === mis?.id);
    expect(held.map((grant) => grant.module).sort()).toEqual([
      'audit-logs',
      'customers',
      'dashboard',
      'data-import-export',
      'dispatch',
      'leads',
      'orders',
      'payments',
      'qc',
      'reports',
    ]);
    // Read-only: nothing but view and export, on every module.
    expect(
      held.every((grant) =>
        Object.entries(grant).every(
          ([key, value]) =>
            !key.startsWith('can') ||
            key === 'canView' ||
            key === 'canExport' ||
            value === false,
        ),
      ),
    ).toBe(true);
  });

  it('gives each built-in it creates its base role default grants, and none to one it keeps', async () => {
    const kept: Row = {
      id: 'kept-agent',
      name: 'Field Agents',
      baseRole: UserRole.SALES_AGENT,
      systemKey: 'SALES_AGENT',
      parentId: null,
      deletedAt: null,
    };
    const { client, rows, grants } = fakeRoles([kept]);

    await seedBuiltInRoles(client);

    expect(grants.some((grant) => grant.roleId === 'kept-agent')).toBe(false);
    const qc = rows.find((row) => row.systemKey === 'QC');
    expect(
      grants
        .filter((grant) => grant.roleId === qc?.id)
        .map((grant) => grant.module)
        .sort(),
    ).toEqual(['documents', 'orders', 'qc']);
  });
});

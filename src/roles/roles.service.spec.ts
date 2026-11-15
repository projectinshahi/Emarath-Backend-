import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUserService } from '../auth/current-user';
import { UserRole } from '../generated/prisma/client';
import { RolesService } from './roles.service';
import { CreateRoleDto, UpdateRoleDto } from './dto/role.dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DEFAULT_ROLE_PERMISSIONS } from '../permissions/default-role-permissions';
import { grantToRow } from '../permissions/effective-permissions';

const ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ROOT = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CHILD = 'cccccccc-1111-4111-8111-cccccccccccc';
const GRANDCHILD = 'dddddddd-1111-4111-8111-dddddddddddd';

/** id/parent/position rows, the shape the hierarchy rules read. */
function graph() {
  return [
    { id: ROOT, name: 'Account Holder', parentId: null, position: 0 },
    { id: CHILD, name: 'User', parentId: ROOT, position: 0 },
    { id: GRANDCHILD, name: 'Agent', parentId: CHILD, position: 0 },
  ];
}

/** Full rows, the shape `list()` maps into RoleNodes. */
function fullRows() {
  return graph().map((r, index) => ({
    ...r,
    baseRole: UserRole.SALES_AGENT,
    systemKey: index === 0 ? 'SUPERADMIN' : null,
    createdAt: new Date('2026-02-04T18:31:45.000Z'),
    createdBy: index === 0 ? null : { name: 'Emarath Admin' },
    _count: { users: index },
  }));
}

function makeService() {
  const roleFindMany = jest.fn();
  const roleFindFirst = jest.fn();
  const roleCreate = jest.fn();
  const roleUpdate = jest.fn();
  const userCount = jest.fn();
  // History (AUD-01): the before-read, the conditional soft delete and the event table.
  const roleFindUniqueOrThrow = jest.fn().mockResolvedValue({
    name: 'User',
    baseRole: UserRole.SALES_AGENT,
    parentId: ROOT,
  });
  const roleUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
  const auditCreateMany = jest.fn();
  const queryRaw = jest.fn().mockResolvedValue([]);
  // The role's grants (B2A / ADR-0102): none stored before a create or a re-point.
  const permissionFindMany = jest.fn().mockResolvedValue([]);
  const permissionDeleteMany = jest.fn().mockResolvedValue({ count: 0 });
  const permissionCreateMany = jest.fn().mockResolvedValue({ count: 0 });
  // Callback transactions run against the same double; array ones resolve their operations.
  const transaction = jest.fn((arg: ((tx: unknown) => unknown) | unknown[]) =>
    typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
  );

  const prisma = {
    role: {
      findMany: roleFindMany,
      findFirst: roleFindFirst,
      findUniqueOrThrow: roleFindUniqueOrThrow,
      create: roleCreate,
      update: roleUpdate,
      updateMany: roleUpdateMany,
    },
    user: { count: userCount },
    rolePermission: {
      findMany: permissionFindMany,
      deleteMany: permissionDeleteMany,
      createMany: permissionCreateMany,
    },
    auditEvent: { createMany: auditCreateMany },
    $queryRaw: queryRaw,
    $transaction: transaction,
  } as unknown as PrismaService;

  const currentUser = {
    resolve: jest
      .fn()
      .mockResolvedValue({ id: ADMIN, role: UserRole.SUPERADMIN }),
  } as unknown as CurrentUserService;

  return {
    service: new RolesService(prisma, currentUser),
    roleFindMany,
    roleFindFirst,
    roleCreate,
    roleUpdate,
    roleUpdateMany,
    roleFindUniqueOrThrow,
    userCount,
    transaction,
    auditCreateMany,
    queryRaw,
    permissionDeleteMany,
    permissionCreateMany,
  };
}

describe('RolesService.list', () => {
  it('derives level, hasChildren and the real assigned count', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue(fullRows());

    const nodes = await service.list();

    expect(nodes.map((n) => [n.name, n.level])).toEqual([
      ['Account Holder', 1],
      ['User', 2],
      ['Agent', 3],
    ]);
    expect(nodes[0].hasChildren).toBe(true);
    expect(nodes[2].hasChildren).toBe(false);
    // straight from the DB count, never a placeholder
    expect(nodes.map((n) => n.assignedCount)).toEqual([0, 1, 2]);
    expect(nodes[0].createdByName).toBeNull();
    expect(nodes[1].createdByName).toBe('Emarath Admin');
    // A built-in is the row with a key (ADR-0101), whatever it is called.
    expect(nodes.map((n) => n.builtIn)).toEqual([true, false, false]);
  });

  it('excludes soft-deleted roles (CLAUDE.md §11 — no automatic filter)', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue([]);

    await service.list();

    expect(roleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deletedAt: null } }),
    );
  });
});

/** The mock argument shapes these assertions read back. */
interface PrismaCall {
  where?: { id: string };
  data: Record<string, unknown>;
}

describe('RolesService.create', () => {
  it('stamps the author and appends after the last sibling', async () => {
    const { service, roleFindMany, roleFindFirst, roleCreate } = makeService();
    roleFindMany.mockResolvedValueOnce(graph()).mockResolvedValue(fullRows());
    roleFindFirst.mockResolvedValue(null);
    roleCreate.mockResolvedValue({
      id: CHILD,
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
    });

    await service.create({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
    });

    const [created] = roleCreate.mock.calls[0] as [PrismaCall];
    expect(created.data).toMatchObject({
      name: 'User',
      parentId: ROOT,
      createdById: ADMIN,
      position: 1,
    });
  });

  it('rejects a duplicate name with a 409 rather than a database 500', async () => {
    const { service, roleFindMany, roleFindFirst } = makeService();
    roleFindMany.mockResolvedValue(graph());
    roleFindFirst.mockResolvedValue({ id: ROOT, deletedAt: null });

    await expect(
      service.create({
        name: 'Account Holder',
        baseRole: UserRole.SALES_AGENT,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('says so when the name belonged to a removed role (unique index spans soft deletes)', async () => {
    const { service, roleFindMany, roleFindFirst } = makeService();
    roleFindMany.mockResolvedValue(graph());
    roleFindFirst.mockResolvedValue({ id: ROOT, deletedAt: new Date() });

    await expect(
      service.create({ name: 'Gone', baseRole: UserRole.SALES_AGENT }),
    ).rejects.toThrow(/removed role/i);
  });

  it('404s when the parent does not exist', async () => {
    const { service, roleFindMany, roleFindFirst } = makeService();
    roleFindMany.mockResolvedValue(graph());
    roleFindFirst.mockResolvedValue(null);

    await expect(
      service.create({
        name: 'Orphan',
        baseRole: UserRole.SALES_AGENT,
        parentId: 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a seventh level — the reference legend defines exactly six', async () => {
    const { service, roleFindMany, roleFindFirst } = makeService();
    // a straight chain already six deep
    const chain = Array.from({ length: 6 }, (_, i) => ({
      id: `f${i}`,
      name: `L${i + 1}`,
      parentId: i === 0 ? null : `f${i - 1}`,
      position: 0,
    }));
    roleFindMany.mockResolvedValue(chain);
    roleFindFirst.mockResolvedValue(null);

    await expect(
      service.create({
        name: 'L7',
        baseRole: UserRole.SALES_AGENT,
        parentId: 'f5',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('RolesService.update — hierarchy invariants', () => {
  it('refuses to make a role its own parent', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue(graph());

    await expect(service.update(ROOT, { parentId: ROOT })).rejects.toThrow(
      /own parent/i,
    );
  });

  it('refuses a cycle: moving a role beneath its own descendant', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue(graph());

    await expect(
      service.update(ROOT, { parentId: GRANDCHILD }),
    ).rejects.toThrow(/descendant/i);
  });

  it('promotes to root when parentId is explicitly null', async () => {
    const { service, roleFindMany, roleUpdate } = makeService();
    roleFindMany.mockResolvedValueOnce(graph()).mockResolvedValue(fullRows());
    roleUpdate.mockResolvedValue({ id: CHILD });

    await service.update(CHILD, { parentId: null });

    const [detached] = roleUpdate.mock.calls[0] as [PrismaCall];
    expect(detached.data).toMatchObject({ parent: { disconnect: true } });
  });

  it('leaves the parent alone when parentId is omitted', async () => {
    const { service, roleFindMany, roleFindFirst, roleUpdate } = makeService();
    roleFindMany.mockResolvedValueOnce(graph()).mockResolvedValue(fullRows());
    roleFindFirst.mockResolvedValue(null);
    roleUpdate.mockResolvedValue({ id: CHILD });

    await service.update(CHILD, { name: 'Renamed' });

    const [renamed] = roleUpdate.mock.calls[0] as [PrismaCall];
    expect(renamed.data).not.toHaveProperty('parent');
    expect(renamed.data.name).toBe('Renamed');
  });
});

describe('RolesService — history (AUD-01)', () => {
  it('records a new role as CREATED, by its author', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.roleCreate.mockResolvedValue({
      id: CHILD,
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
    });

    await mocks.service.create({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
    });

    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityType: 'ROLE',
          entityId: CHILD,
          leadId: null,
          action: 'CREATED',
          actorType: 'USER',
          actorId: ADMIN,
          source: 'roles.create',
          after: { name: 'User', baseRole: 'SALES_AGENT', parentId: ROOT },
        }),
        // Its starting grants (B2A / ADR-0102).
        expect.objectContaining({
          entityId: CHILD,
          action: 'PERMISSIONS_CHANGED',
          source: 'roles.create',
        }),
      ],
    });
  });

  it('records what an edit changed — a new base role is what the members get', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_MANAGER,
      parentId: ROOT,
    });

    await mocks.service.update(CHILD, { baseRole: UserRole.SALES_MANAGER });

    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: CHILD,
          action: 'UPDATED',
          source: 'roles.update',
          before: { baseRole: 'SALES_AGENT' },
          after: { baseRole: 'SALES_MANAGER' },
        }),
        // The new base role's grants replace the old (B2A / ADR-0102).
        expect.objectContaining({
          entityId: CHILD,
          action: 'PERMISSIONS_CHANGED',
          source: 'roles.update',
        }),
      ],
    });
  });

  it('records nothing for an edit that changes nothing', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
    });

    await mocks.service.update(CHILD, { baseRole: UserRole.SALES_AGENT });

    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
  });

  it('records a move on the dragged role only, with its old and new place', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());

    await mocks.service.move(GRANDCHILD, { parentId: null, position: 0 });

    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: GRANDCHILD,
          action: 'MOVED',
          source: 'roles.move',
          before: { parentId: CHILD },
          after: { parentId: null },
        }),
      ],
    });
  });
});

describe('RolesService.move', () => {
  it('renumbers the destination siblings in one transaction', async () => {
    const { service, roleFindMany, transaction } = makeService();
    roleFindMany.mockResolvedValueOnce(graph()).mockResolvedValue(fullRows());

    await service.move(GRANDCHILD, { parentId: null, position: 0 });

    expect(transaction).toHaveBeenCalledTimes(1);
    // both roots plus the arriving role are rewritten together, with the move's history
    const [batch] = transaction.mock.calls[0] as [unknown[]];
    expect(batch).toHaveLength(3);
  });

  it('will not drop a role into its own subtree', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue(graph());

    await expect(
      service.move(ROOT, { parentId: CHILD, position: 0 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('RolesService.remove', () => {
  it('refuses while child roles remain', async () => {
    const { service, roleFindMany } = makeService();
    roleFindMany.mockResolvedValue(graph());

    await expect(service.remove(ROOT)).rejects.toThrow(/roles beneath it/i);
  });

  it('refuses while team members still hold the role', async () => {
    const { service, roleFindMany, userCount } = makeService();
    roleFindMany.mockResolvedValue(graph());
    userCount.mockResolvedValue(3);

    await expect(service.remove(GRANDCHILD)).rejects.toThrow(
      /assigned to 3 team members/i,
    );
  });

  it('soft-deletes an unused leaf rather than erasing the row', async () => {
    const { service, roleFindMany, userCount, roleUpdateMany } = makeService();
    roleFindMany.mockResolvedValue(graph());
    userCount.mockResolvedValue(0);

    await expect(service.remove(GRANDCHILD)).resolves.toEqual({
      id: GRANDCHILD,
    });
    const [removed] = roleUpdateMany.mock.calls[0] as [
      PrismaCall & { where: { id: string; deletedAt: null } },
    ];
    expect(removed.where).toEqual({ id: GRANDCHILD, deletedAt: null });
    expect(removed.data.deletedAt).toBeInstanceOf(Date);
  });

  it('records the removal with the role as it stood; a removal that lost the race is a 404 and records nothing', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(graph());
    mocks.userCount.mockResolvedValue(0);
    mocks.roleFindUniqueOrThrow.mockResolvedValue({
      name: 'Agent',
      baseRole: UserRole.SALES_AGENT,
      parentId: CHILD,
    });

    await mocks.service.remove(GRANDCHILD);
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityType: 'ROLE',
          entityId: GRANDCHILD,
          action: 'DELETED',
          actorId: ADMIN,
          source: 'roles.delete',
          before: { name: 'Agent', baseRole: 'SALES_AGENT', parentId: CHILD },
        }),
      ],
    });

    const late = makeService();
    late.roleFindMany.mockResolvedValue(graph());
    late.userCount.mockResolvedValue(0);
    late.roleUpdateMany.mockResolvedValue({ count: 0 });
    await expect(late.service.remove(GRANDCHILD)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(late.auditCreateMany).not.toHaveBeenCalled();
  });

  it('counts only live members when deciding (soft-deleted users do not block)', async () => {
    const { service, roleFindMany, userCount, roleUpdate } = makeService();
    roleFindMany.mockResolvedValue(graph());
    userCount.mockResolvedValue(0);
    roleUpdate.mockResolvedValue({ id: GRANDCHILD });

    await service.remove(GRANDCHILD);

    expect(userCount).toHaveBeenCalledWith({
      where: { roleId: GRANDCHILD, deletedAt: null },
    });
  });
});

/** The graph with ROOT as the built-in "Account Holder" (ADR-0101). */
function keyedGraph() {
  return graph().map((r) => ({
    ...r,
    systemKey: r.id === ROOT ? 'SUPERADMIN' : null,
  }));
}

describe('RolesService — built-in roles and roles with members (ADR-0101)', () => {
  it('never deletes a built-in role, records the refusal, and checks nothing else first', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(keyedGraph());

    await expect(mocks.service.remove(ROOT)).rejects.toThrow(
      new ConflictException(
        'Built-in roles cannot be deleted. You can rename them.',
      ),
    );
    expect(mocks.roleUpdateMany).not.toHaveBeenCalled();
    expect(mocks.userCount).not.toHaveBeenCalled();
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityType: 'ROLE',
          entityId: ROOT,
          action: 'DELETE_BLOCKED',
          actorId: ADMIN,
          source: 'roles.delete',
          metadata: { reason: 'BUILT_IN_ROLE' },
        }),
      ],
    });
  });

  it('still deletes an unused custom role', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(keyedGraph());
    mocks.userCount.mockResolvedValue(0);

    await expect(mocks.service.remove(GRANDCHILD)).resolves.toEqual({
      id: GRANDCHILD,
    });
    expect(mocks.roleUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a new base role for a built-in role, changes nothing and records why', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(keyedGraph());
    mocks.roleFindUniqueOrThrow.mockResolvedValue({
      name: 'Account Holder',
      baseRole: UserRole.SUPERADMIN,
      parentId: null,
      systemKey: 'SUPERADMIN',
    });

    await expect(
      mocks.service.update(ROOT, { baseRole: UserRole.SALES_AGENT }),
    ).rejects.toThrow(/Built-in roles keep their access level/);

    expect(mocks.roleUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreateMany).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: ROOT,
          action: 'UPDATE_BLOCKED',
          source: 'roles.update',
          metadata: {
            reason: 'BUILT_IN_ROLE',
            attemptedBaseRole: 'SALES_AGENT',
          },
        }),
      ],
    });
  });

  it('renames a built-in role, as long as its base role stays (the edit form re-sends it)', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(keyedGraph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null); // name free
    mocks.roleFindUniqueOrThrow.mockResolvedValue({
      name: 'Account Holder',
      baseRole: UserRole.SUPERADMIN,
      parentId: null,
      systemKey: 'SUPERADMIN',
    });
    mocks.roleUpdate.mockResolvedValue({
      name: 'Admin',
      baseRole: UserRole.SUPERADMIN,
      parentId: null,
    });

    await mocks.service.update(ROOT, {
      name: 'Admin',
      baseRole: UserRole.SUPERADMIN,
    });

    const [call] = mocks.roleUpdate.mock.calls[0] as [PrismaCall];
    expect(call.data).toEqual({
      name: 'Admin',
      baseRole: UserRole.SUPERADMIN,
    });
    expect(mocks.userCount).not.toHaveBeenCalled();
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: ROOT,
          before: { name: 'Account Holder' },
          after: { name: 'Admin' },
        }),
      ],
    });
  });

  it('refuses a new base role for a custom role someone holds, counting members under the row lock', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(keyedGraph());
    mocks.userCount.mockResolvedValue(2);

    await expect(
      mocks.service.update(CHILD, { baseRole: UserRole.SALES_MANAGER }),
    ).rejects.toThrow(
      new ConflictException(
        'This role is assigned to 2 team members, so its access level cannot change while they hold it. Move them to another role through an approved change first; their access is never changed automatically.',
      ),
    );

    expect(mocks.userCount).toHaveBeenCalledWith({
      where: { roleId: CHILD, deletedAt: null },
    });
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.userCount.mock.invocationCallOrder[0],
    );
    expect(mocks.roleUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: CHILD,
          action: 'UPDATE_BLOCKED',
          metadata: {
            reason: 'ROLE_HAS_MEMBERS',
            members: 2,
            attemptedBaseRole: 'SALES_MANAGER',
          },
        }),
      ],
    });
  });

  it('re-points a custom role nobody holds', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(keyedGraph())
      .mockResolvedValue(fullRows());
    mocks.userCount.mockResolvedValue(0);
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_MANAGER,
      parentId: ROOT,
    });

    await mocks.service.update(CHILD, { baseRole: UserRole.SALES_MANAGER });

    expect(mocks.roleUpdate).toHaveBeenCalledTimes(1);
  });

  it('answers the refusal the same way when its audit write fails', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(keyedGraph());
    mocks.userCount.mockResolvedValue(1);
    mocks.auditCreateMany.mockRejectedValue(new Error('audit down'));

    await expect(
      mocks.service.update(CHILD, { baseRole: UserRole.QC }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mocks.roleUpdate).not.toHaveBeenCalled();
  });
});

describe('RolesService — role grants (B2A / ADR-0102)', () => {
  it("gives a new role its base role's default grants and records them", async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.roleCreate.mockResolvedValue({
      id: CHILD,
      name: 'Field QC',
      baseRole: UserRole.QC,
      parentId: null,
    });

    await mocks.service.create({ name: 'Field QC', baseRole: UserRole.QC });

    expect(mocks.permissionCreateMany).toHaveBeenCalledWith({
      data: DEFAULT_ROLE_PERMISSIONS[UserRole.QC].map((grant) => ({
        roleId: CHILD,
        ...grantToRow(grant),
      })),
    });
    const [{ data }] = mocks.auditCreateMany.mock.calls[0] as [
      { data: { action: string; after?: Record<string, unknown> }[] },
    ];
    expect(data.map((event) => event.action)).toEqual([
      'CREATED',
      'PERMISSIONS_CHANGED',
    ]);
    expect(Object.keys(data[1].after ?? {}).sort()).toEqual([
      'documents',
      'orders',
      'qc',
    ]);
  });

  it("resets an unheld custom role's grants when it is re-pointed", async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.userCount.mockResolvedValue(0);
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.ACCOUNTS_EXECUTIVE,
      parentId: ROOT,
    });

    await mocks.service.update(CHILD, {
      baseRole: UserRole.ACCOUNTS_EXECUTIVE,
    });

    expect(mocks.permissionDeleteMany).toHaveBeenCalledWith({
      where: { roleId: CHILD },
    });
    expect(mocks.permissionCreateMany).toHaveBeenCalledWith({
      data: DEFAULT_ROLE_PERMISSIONS[UserRole.ACCOUNTS_EXECUTIVE].map(
        (grant) => ({ roleId: CHILD, ...grantToRow(grant) }),
      ),
    });
  });

  it('leaves the grants alone on a rename, a move, or a re-sent base role', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.roleUpdate.mockResolvedValue({
      name: 'Users',
      baseRole: UserRole.SALES_AGENT,
      parentId: null,
    });

    await mocks.service.update(CHILD, {
      name: 'Users',
      baseRole: UserRole.SALES_AGENT,
      parentId: null,
    });

    expect(mocks.permissionDeleteMany).not.toHaveBeenCalled();
    expect(mocks.permissionCreateMany).not.toHaveBeenCalled();
  });
});

describe('RolesService — role description', () => {
  it('stores a trimmed description on create and records it in CREATED', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.roleCreate.mockImplementation(
      (args: { data: { description: string | null } }) =>
        Promise.resolve({
          id: CHILD,
          name: 'User',
          baseRole: UserRole.SALES_AGENT,
          parentId: ROOT,
          description: args.data.description,
        }),
    );

    await mocks.service.create({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
      description: '  Handles walk-in customers  ',
    });

    const [{ data }] = mocks.roleCreate.mock.calls[0] as [
      { data: { description: string | null } },
    ];
    expect(data.description).toBe('Handles walk-in customers');
    const [{ data: events }] = mocks.auditCreateMany.mock.calls[0] as [
      { data: { action: string; after: Record<string, unknown> }[] },
    ];
    expect(events[0].after.description).toBe('Handles walk-in customers');
  });

  it.each([
    ['blank', '   '],
    ['absent', undefined],
  ])('stores no description when it is %s', async (_, description) => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.roleCreate.mockResolvedValue({
      id: CHILD,
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
      description: null,
    });

    await mocks.service.create({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      description,
    });

    const [{ data }] = mocks.roleCreate.mock.calls[0] as [
      { data: { description: string | null } },
    ];
    expect(data.description).toBeNull();
  });

  it('records a description change as UPDATED with only that field, built-in roles included', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleFindUniqueOrThrow.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
      description: null,
      systemKey: 'SALES_AGENT',
    });
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
      description: 'Field sales',
    });

    await mocks.service.update(CHILD, { description: 'Field sales' });

    const [{ data }] = mocks.roleUpdate.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).toEqual({ description: 'Field sales' });
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityId: CHILD,
          action: 'UPDATED',
          source: 'roles.update',
          before: { description: null },
          after: { description: 'Field sales' },
        }),
      ],
    });
    // A description changes nothing about access: no grants are touched.
    expect(mocks.permissionDeleteMany).not.toHaveBeenCalled();
    expect(mocks.permissionCreateMany).not.toHaveBeenCalled();
  });

  it('clears the description with null', async () => {
    const mocks = makeService();
    mocks.roleFindMany
      .mockResolvedValueOnce(graph())
      .mockResolvedValue(fullRows());
    mocks.roleUpdate.mockResolvedValue({
      name: 'User',
      baseRole: UserRole.SALES_AGENT,
      parentId: ROOT,
      description: null,
    });

    await mocks.service.update(CHILD, { description: null });

    const [{ data }] = mocks.roleUpdate.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).toEqual({ description: null });
  });

  it('returns one role with its description, and 404 for an unknown one', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue(
      fullRows().map((row) => ({
        ...row,
        description: row.id === CHILD ? 'Field sales' : null,
      })),
    );

    await expect(mocks.service.detail(CHILD)).resolves.toMatchObject({
      id: CHILD,
      name: 'User',
      description: 'Field sales',
      builtIn: false,
    });
    await expect(
      mocks.service.detail('eeeeeeee-1111-4111-8111-eeeeeeeeeeee'),
    ).rejects.toThrow('Role not found.');
  });

  it('refuses a description over 500 characters', async () => {
    const errors = await validate(
      plainToInstance(UpdateRoleDto, { description: 'x'.repeat(501) }),
    );
    expect(errors.map((error) => error.property)).toEqual(['description']);
    expect(
      await validate(
        plainToInstance(CreateRoleDto, {
          name: 'R',
          baseRole: UserRole.SALES_AGENT,
          description: 'x'.repeat(500),
        }),
      ),
    ).toEqual([]);
  });
});

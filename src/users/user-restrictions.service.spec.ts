import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserRole } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { ROLES_KEY } from '../auth/roles.decorator';
import { effectivePermissions } from '../permissions/effective-permissions';
import { PrismaService } from '../prisma/prisma.service';
import { SetUserRestrictionsDto } from './dto/user-restriction.dto';
import { UserRestrictionsController } from './user-restrictions.controller';
import { UserRestrictionsService } from './user-restrictions.service';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';

const row = (over: Record<string, unknown> = {}) => ({
  module: 'leads',
  denyView: false,
  denyCreate: false,
  denyEdit: false,
  denyDelete: true,
  denyApprove: false,
  denyExport: true,
  maxScope: null,
  ...over,
});

function makeService(stored: ReturnType<typeof row>[][] = [[], []]) {
  const findMany = jest.fn();
  for (const rows of stored) findMany.mockResolvedValueOnce(rows);
  findMany.mockResolvedValue([]);
  const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  const createMany = jest.fn().mockResolvedValue({ count: 0 });
  const auditCreateMany = jest.fn().mockResolvedValue({ count: 1 });
  const queryRaw = jest.fn().mockResolvedValue([]);
  const userFindFirst = jest.fn().mockResolvedValue({ id: AGENT });
  const restriction = { findMany, deleteMany, createMany };
  const tx = {
    $queryRaw: queryRaw,
    userPermissionRestriction: restriction,
    auditEvent: { createMany: auditCreateMany },
  };
  const prisma = {
    user: { findFirst: userFindFirst },
    userPermissionRestriction: restriction,
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const currentUser = {
    resolve: jest.fn().mockResolvedValue({ id: ADMIN }),
  } as unknown as CurrentUserService;
  return {
    service: new UserRestrictionsService(prisma, currentUser),
    findMany,
    deleteMany,
    createMany,
    auditCreateMany,
    queryRaw,
    userFindFirst,
  };
}

const body = (restrictions: unknown[]) =>
  plainToInstance(SetUserRestrictionsDto, { restrictions });

describe('UserRestrictionsService.set (UPR-1)', () => {
  it('replaces the set under the account lock and records one PERMISSIONS_CHANGED with before and after', async () => {
    const m = makeService([[], [row()]]);

    const saved = await m.service.set(
      AGENT,
      body([{ module: 'leads', deny: ['delete', 'export', 'export'] }]),
    );

    expect(saved).toEqual([{ module: 'leads', deny: ['delete', 'export'] }]);
    expect(m.queryRaw).toHaveBeenCalledTimes(1);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { userId: AGENT } });
    expect(m.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: AGENT,
          module: 'leads',
          denyView: false,
          denyCreate: false,
          denyEdit: false,
          denyDelete: true,
          denyApprove: false,
          denyExport: true,
          maxScope: null,
        },
      ],
    });
    const [{ data }] = m.auditCreateMany.mock.calls[0] as [
      { data: Record<string, unknown>[] },
    ];
    expect(data).toEqual([
      expect.objectContaining({
        entityType: 'USER',
        entityId: AGENT,
        action: 'PERMISSIONS_CHANGED',
        actorId: ADMIN,
        source: 'users.restrictions',
        before: { restrictions: [] },
        after: {
          restrictions: [{ module: 'leads', deny: ['delete', 'export'] }],
        },
      }),
    ]);
  });

  it('records nothing when the set is unchanged', async () => {
    const m = makeService([[row()], [row()]]);
    await m.service.set(
      AGENT,
      body([{ module: 'leads', deny: ['delete', 'export'] }]),
    );
    expect(m.auditCreateMany).not.toHaveBeenCalled();
  });

  it('clears every restriction with an empty set', async () => {
    const m = makeService([[row()], []]);
    await expect(m.service.set(AGENT, body([]))).resolves.toEqual([]);
    expect(m.createMany).toHaveBeenCalledWith({ data: [] });
    expect(m.auditCreateMany).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown[], string]>([
    [
      'the same module twice',
      [
        { module: 'leads', deny: ['edit'] },
        { module: 'leads', maxScope: 'OWN' },
      ],
      'Each module can be restricted once.',
    ],
    [
      'a restriction that takes nothing away',
      [{ module: 'leads', deny: [] }],
      'The leads restriction takes nothing away.',
    ],
  ])('refuses %s before writing', async (_, restrictions, message) => {
    const m = makeService();
    await expect(m.service.set(AGENT, body(restrictions))).rejects.toThrow(
      new BadRequestException(message),
    );
    expect(m.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses to restrict the caller's own account", async () => {
    const m = makeService();
    await expect(
      m.service.set(ADMIN, body([{ module: 'leads', deny: ['edit'] }])),
    ).rejects.toThrow('You cannot restrict your own account.');
    expect(m.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses an unknown or deleted account (404) before writing', async () => {
    const m = makeService();
    m.userFindFirst.mockResolvedValue(null);
    await expect(
      m.service.set(AGENT, body([{ module: 'leads', deny: ['edit'] }])),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(m.deleteMany).not.toHaveBeenCalled();
  });
});

describe('UserRestrictionsService.permissions (UPR-1 preview)', () => {
  it("shows the role's grants, the restrictions and what they would leave, marked not enforced", async () => {
    const m = makeService();
    m.userFindFirst.mockResolvedValue({
      role: UserRole.SALES_AGENT,
      orgRole: null,
      permissionRestrictions: [row({ module: 'leads', maxScope: 'NONE' })],
    });

    const preview = await m.service.permissions(AGENT);

    const grants = effectivePermissions({ role: UserRole.SALES_AGENT });
    expect(preview.roleGrants).toEqual(grants);
    expect(preview.restrictions).toEqual([
      { module: 'leads', deny: ['delete', 'export'], maxScope: 'NONE' },
    ]);
    expect(preview.effective.leads).toBeUndefined();
    expect(preview.effective.reports).toEqual(grants.reports);
    expect(preview.restrictionsEnforced).toBe(false);
    expect(preview.role).toBeNull();
  });
});

describe('SetUserRestrictionsDto', () => {
  it.each<[string, unknown]>([
    ['an unknown module', [{ module: 'payroll', deny: ['view'] }]],
    ['an unknown action', [{ module: 'leads', deny: ['fly'] }]],
    ['an unknown scope', [{ module: 'leads', maxScope: 'toString' }]],
    ['a list that is not one', 'leads'],
  ])('refuses %s', async (_, restrictions) => {
    const errors = await validate(
      plainToInstance(SetUserRestrictionsDto, { restrictions }),
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a full, valid set', async () => {
    const errors = await validate(
      body([
        { module: 'leads', deny: ['delete'], maxScope: 'OWN' },
        { module: 'reports', maxScope: 'NONE' },
      ]),
    );
    expect(errors).toEqual([]);
  });
});

describe('UserRestrictionsController', () => {
  it('is the Admin only, like the rest of team-member administration', () => {
    expect(
      new Reflector().get<UserRole[]>(ROLES_KEY, UserRestrictionsController),
    ).toEqual([UserRole.SUPERADMIN]);
  });
});

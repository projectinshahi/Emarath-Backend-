import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserRole } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { ROLES_KEY } from '../auth/roles.decorator';
import { DEFAULT_ROLE_PERMISSIONS } from '../permissions/default-role-permissions';
import { grantToRow } from '../permissions/effective-permissions';
import { PERMISSION_CATALOGUE } from '../permissions/permission-catalogue';
import {
  REQUIRED_PERMISSION_KEY,
  type RequiredPermission,
} from '../permissions/require-permission.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { SetRoleGrantsDto } from './dto/role-grants.dto';
import { RoleGrantsService } from './role-grants.service';
import { RolesController } from './roles.controller';

const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN = '11111111-1111-4111-8111-111111111111';

const agentRows = () =>
  DEFAULT_ROLE_PERMISSIONS[UserRole.SALES_AGENT].map(grantToRow);
const role = (over: Record<string, unknown> = {}) => ({
  id: ROLE_ID,
  name: 'Senior Agents',
  baseRole: UserRole.SALES_AGENT as UserRole,
  systemKey: null as string | null,
  permissions: agentRows(),
  ...over,
});

function makeService(roles: ReturnType<typeof role>[]) {
  const findFirst = jest.fn();
  for (const r of roles) findFirst.mockResolvedValueOnce(r);
  findFirst.mockResolvedValue(roles[roles.length - 1] ?? null);
  const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  const createMany = jest.fn().mockResolvedValue({ count: 0 });
  const auditCreateMany = jest.fn().mockResolvedValue({ count: 1 });
  const auditCreate = jest.fn().mockResolvedValue({});
  const queryRaw = jest.fn().mockResolvedValue([]);
  const tx = {
    $queryRaw: queryRaw,
    role: { findFirst },
    rolePermission: { deleteMany, createMany },
    auditEvent: { createMany: auditCreateMany, create: auditCreate },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const currentUser = {
    resolve: jest.fn().mockResolvedValue({ id: ADMIN }),
  } as unknown as CurrentUserService;
  return {
    service: new RoleGrantsService(prisma, currentUser),
    findFirst,
    deleteMany,
    createMany,
    auditCreateMany,
    auditCreate,
    queryRaw,
  };
}

const body = (grants: unknown[]) =>
  plainToInstance(SetRoleGrantsDto, { grants });
const leadsOnly = [
  { module: 'leads', actions: ['view', 'edit'], scope: 'OWN' },
  { module: 'dashboard', actions: ['view'], scope: 'OWN' },
];
type AuditRow = {
  action: string;
  entityType: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  metadata: Record<string, unknown>;
};
const firstRow = (mock: jest.Mock): AuditRow =>
  (mock.mock.calls[0] as [{ data: AuditRow[] }])[0].data[0];

describe('RoleGrantsService.get', () => {
  it('lists every module with the grant, the base default and HOLD parts; marked shadow', async () => {
    const { service } = makeService([role()]);
    const view = await service.get(ROLE_ID);
    expect(view.modules).toHaveLength(PERMISSION_CATALOGUE.length);
    expect(view.editable).toBe(true);
    expect(view.source).toBe('ROLE_GRANTS');
    expect(view.permissionEnforcement).toBe('shadow');
    const leads = view.modules.find((m) => m.module === 'leads')!;
    expect(leads.granted).toEqual({
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'OWN',
    });
    expect(leads.baseDefault).toEqual(leads.granted);
    expect(leads.openDecisions).toContain('Q11');
    expect(
      view.modules.find((m) => m.module === 'payments')!.granted,
    ).toBeNull();
  });

  it('shows a built-in role and an Admin-based role read-only, with the reason', async () => {
    const builtIn = await makeService([
      role({ systemKey: 'SALES_AGENT' }),
    ]).service.get(ROLE_ID);
    expect(builtIn).toMatchObject({ editable: false, role: { builtIn: true } });
    expect(builtIn.readOnlyReason).toContain('ADR-0103');
    const admin = await makeService([
      role({ baseRole: UserRole.SUPERADMIN, permissions: [] }),
    ]).service.get(ROLE_ID);
    expect(admin.editable).toBe(false);
    expect(admin.readOnlyReason).toContain('ADM-1');
    expect(admin.source).toBe('DEFAULTS_NO_GRANTS');
  });

  it('refuses an unknown or removed role (404)', async () => {
    const { service, findFirst } = makeService([]);
    findFirst.mockResolvedValue(null);
    await expect(service.get(ROLE_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('RoleGrantsService.set', () => {
  it('replaces the grants under the role lock and records one PERMISSIONS_CHANGED with only the changed modules', async () => {
    const after = role({
      permissions: leadsOnly.map((g) => grantToRow(g as never)),
    });
    const { service, deleteMany, createMany, auditCreateMany, queryRaw } =
      makeService([role(), role(), after]);
    const view = await service.set(ROLE_ID, body(leadsOnly));

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: ROLE_ID } });
    const created = (
      createMany.mock.calls[0] as [{ data: { module: string }[] }]
    )[0].data;
    expect(created.map((r) => r.module).sort()).toEqual(['dashboard', 'leads']);
    const event = firstRow(auditCreateMany);
    expect(event).toMatchObject({
      action: 'PERMISSIONS_CHANGED',
      entityType: 'ROLE',
    });
    expect(Object.keys(event.after)).toContain('leads');
    expect(Object.keys(event.after)).not.toContain('dashboard');
    expect(event.after.orders).toBeNull();
    expect(view.modules.find((m) => m.module === 'leads')!.granted).toEqual({
      actions: ['view', 'edit'],
      scope: 'OWN',
    });
  });

  it('records nothing when the grants are unchanged', async () => {
    const same = DEFAULT_ROLE_PERMISSIONS[UserRole.SALES_AGENT].map((g) => ({
      module: g.module,
      actions: [...g.actions],
      scope: g.scope,
    }));
    const { service, auditCreateMany } = makeService([role(), role(), role()]);
    await service.set(ROLE_ID, body(same));
    expect(auditCreateMany).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an action the base role lacks',
      [{ module: 'leads', actions: ['view', 'delete'], scope: 'OWN' }],
      'beyond the base role',
    ],
    [
      'a scope wider than the base role',
      [{ module: 'leads', actions: ['view'], scope: 'ALL' }],
      'wider than',
    ],
    [
      'a module the base role lacks',
      [{ module: 'payments', actions: ['view'], scope: 'OWN' }],
      'grants nothing here',
    ],
    [
      'an action without View',
      [{ module: 'leads', actions: ['edit'], scope: 'OWN' }],
      'without View',
    ],
    ['a module listed twice', [...leadsOnly, leadsOnly[0]], 'listed once'],
    ['no grant at all', [], 'at least one permission'],
  ])('refuses %s (400) before writing', async (_, grants, text) => {
    const { service, deleteMany, auditCreateMany } = makeService([role()]);
    const failure = service.set(ROLE_ID, body(grants));
    await expect(failure).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.set(ROLE_ID, body(grants))).rejects.toThrow(text);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(auditCreateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a built-in role', { systemKey: 'SALES_AGENT' }, 'BUILT_IN_ROLE'],
    [
      'an Admin-based custom role',
      { baseRole: UserRole.SUPERADMIN },
      'ADMIN_ROLE',
    ],
  ])(
    'refuses %s (409), writes nothing and records the refusal',
    async (_, over, reason) => {
      const { service, deleteMany, auditCreateMany, auditCreate } = makeService(
        [role(over)],
      );
      await expect(
        service.set(ROLE_ID, body(leadsOnly)),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(deleteMany).not.toHaveBeenCalled();
      const refusal =
        auditCreateMany.mock.calls.length > 0
          ? firstRow(auditCreateMany)
          : (auditCreate.mock.calls[0] as [{ data: AuditRow }])[0].data;
      expect(refusal).toMatchObject({
        action: 'UPDATE_BLOCKED',
        metadata: { reason },
      });
    },
  );

  it('refuses (409) when the base role changed while editing, and writes nothing', async () => {
    const { service, deleteMany } = makeService([
      role(),
      role({ baseRole: UserRole.SALES_MANAGER }),
    ]);
    await expect(service.set(ROLE_ID, body(leadsOnly))).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('Role permission routes', () => {
  const reflector = new Reflector();
  const handler = (name: 'permissions' | 'setPermissions') =>
    Object.getOwnPropertyDescriptor(RolesController.prototype, name)!.value as (
      ...args: never[]
    ) => unknown;

  it('are Admin only and declare User and Role Management view / edit', () => {
    expect(reflector.get<UserRole[]>(ROLES_KEY, RolesController)).toEqual([
      UserRole.SUPERADMIN,
    ]);
    expect(
      reflector.get<RequiredPermission>(
        REQUIRED_PERMISSION_KEY,
        handler('permissions'),
      ),
    ).toEqual({ module: 'user-management', action: 'view' });
    expect(
      reflector.get<RequiredPermission>(
        REQUIRED_PERMISSION_KEY,
        handler('setPermissions'),
      ),
    ).toEqual({ module: 'user-management', action: 'edit' });
  });

  it.each([
    [{ grants: 'leads' }],
    [{ grants: [{ module: 'payroll', actions: ['view'], scope: 'OWN' }] }],
    [{ grants: [{ module: 'leads', actions: ['fly'], scope: 'OWN' }] }],
    [{ grants: [{ module: 'leads', actions: ['view'], scope: 'NONE' }] }],
  ])('refuse a malformed body %j', async (input) => {
    expect(
      await validate(plainToInstance(SetRoleGrantsDto, input)),
    ).not.toHaveLength(0);
  });
});

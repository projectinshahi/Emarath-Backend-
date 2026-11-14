import { UserRole } from '../generated/prisma/client';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import { grantToRow } from './effective-permissions';
import {
  resetRolePermissions,
  rolePermissionChangeEvent,
} from './role-permissions';

const ACTOR = { type: 'USER' as const, id: 'admin' };

describe('rolePermissionChangeEvent (B2A)', () => {
  it('records only the modules that changed, before and after, by whom', () => {
    const event = rolePermissionChangeEvent(
      'role-1',
      [
        { module: 'leads', actions: ['view', 'edit'], scope: 'TEAM' },
        { module: 'reports', actions: ['view'], scope: 'TEAM' },
      ],
      [
        { module: 'leads', actions: ['view'], scope: 'TEAM' },
        { module: 'reports', actions: ['view'], scope: 'TEAM' },
        { module: 'payments', actions: ['view'], scope: 'OWN' },
      ],
      ACTOR,
      'roles.update',
    );
    expect(event).toEqual({
      entityType: 'ROLE',
      entityId: 'role-1',
      leadId: null,
      action: 'PERMISSIONS_CHANGED',
      actor: ACTOR,
      source: 'roles.update',
      before: {
        leads: { actions: ['view', 'edit'], scope: 'TEAM' },
        payments: null,
      },
      after: {
        leads: { actions: ['view'], scope: 'TEAM' },
        payments: { actions: ['view'], scope: 'OWN' },
      },
    });
  });

  it('records nothing when nothing changed', () => {
    const grants = [{ module: 'leads', actions: ['view'], scope: 'ALL' }];
    expect(
      rolePermissionChangeEvent('r', grants, grants, ACTOR, 's'),
    ).toBeNull();
  });
});

describe('resetRolePermissions (B2A)', () => {
  it('replaces a role’s grants with its base role’s defaults', async () => {
    const stored = [
      grantToRow({ module: 'leads', actions: ['view'], scope: 'OWN' }),
    ];
    const tx = {
      rolePermission: {
        findMany: jest.fn().mockResolvedValue(stored),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        createMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
    };

    const event = await resetRolePermissions(
      tx as never,
      'role-1',
      UserRole.QC,
      ACTOR,
      'roles.update',
    );

    expect(tx.rolePermission.deleteMany).toHaveBeenCalledWith({
      where: { roleId: 'role-1' },
    });
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: DEFAULT_ROLE_PERMISSIONS[UserRole.QC].map((grant) => ({
        roleId: 'role-1',
        ...grantToRow(grant),
      })),
    });
    expect(event?.action).toBe('PERMISSIONS_CHANGED');
  });

  it('gives a role based on MIS the MIS column (R1)', async () => {
    const tx = {
      rolePermission: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn(),
      },
    };
    const event = await resetRolePermissions(
      tx as never,
      'role-mis',
      UserRole.MIS,
      ACTOR,
      'roles.create',
    );
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: DEFAULT_ROLE_PERMISSIONS[UserRole.MIS].map((grant) => ({
        roleId: 'role-mis',
        ...grantToRow(grant),
      })),
    });
    expect(event).not.toBeNull();
  });
});

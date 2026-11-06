import { UserRole } from '../generated/prisma/client';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import {
  effectivePermissions,
  grantToRow,
  hasPermission,
  RolePermissionRow,
} from './effective-permissions';

const agentDefaults = effectivePermissions({ role: UserRole.SALES_AGENT });

/** Stored grants that differ from the agent defaults, so the test can tell which were used. */
const STORED: RolePermissionRow[] = [
  grantToRow({ module: 'leads', actions: ['view'], scope: 'OWN' }),
];

describe('effectivePermissions (B2A)', () => {
  it('uses the linked role’s stored grants when the link is sound', () => {
    const permissions = effectivePermissions({
      role: UserRole.SALES_AGENT,
      orgRole: {
        baseRole: UserRole.SALES_AGENT,
        deletedAt: null,
        permissions: STORED,
      },
    });
    expect(permissions).toEqual({ leads: { actions: ['view'], scope: 'OWN' } });
  });

  it.each([
    ['there is no role link (N1)', null],
    [
      'the role was removed',
      {
        baseRole: UserRole.SALES_AGENT,
        deletedAt: new Date('2026-11-01T00:00:00Z'),
        permissions: STORED,
      },
    ],
    [
      'the role no longer grants the account’s internal role (I1)',
      {
        baseRole: UserRole.SALES_MANAGER,
        deletedAt: null,
        permissions: STORED,
      },
    ],
    [
      'the role has no stored grants yet',
      { baseRole: UserRole.SALES_AGENT, deletedAt: null, permissions: [] },
    ],
  ])('falls back to the internal role’s defaults when %s', (_, orgRole) => {
    expect(
      effectivePermissions({ role: UserRole.SALES_AGENT, orgRole }),
    ).toEqual(agentDefaults);
  });

  it('ignores a stored grant the catalogue rejects', () => {
    const permissions = effectivePermissions({
      role: UserRole.SALES_AGENT,
      orgRole: {
        baseRole: UserRole.SALES_AGENT,
        deletedAt: null,
        permissions: [
          ...STORED,
          { ...STORED[0], module: 'invoices' },
          { ...STORED[0], module: 'dashboard', canEdit: true },
        ],
      },
    });
    expect(Object.keys(permissions)).toEqual(['leads']);
  });

  it('gives MIS nothing', () => {
    expect(effectivePermissions({ role: UserRole.MIS })).toEqual({});
    expect(DEFAULT_ROLE_PERMISSIONS[UserRole.MIS]).toEqual([]);
  });

  it('answers a permission check from the effective set only', () => {
    expect(hasPermission(agentDefaults, 'leads', 'edit')).toBe(true);
    expect(hasPermission(agentDefaults, 'leads', 'delete')).toBe(false);
    expect(hasPermission(agentDefaults, 'payments', 'view')).toBe(false);
    expect(hasPermission(undefined, 'leads', 'view')).toBe(false);
  });
});

import {
  grantProblem,
  isOffered,
  PERMISSION_CATALOGUE,
  PERMISSION_MODULES,
} from './permission-catalogue';
import { RequirePermission } from './require-permission.decorator';
import type { PermissionModule } from './permission-catalogue';

describe('Permission catalogue (B2A)', () => {
  it('lists the twelve client modules, plus Documents flagged as outside the PDF', () => {
    expect(
      PERMISSION_CATALOGUE.filter((entry) => entry.inClientSpec).map(
        (entry) => entry.label,
      ),
    ).toEqual([
      'Dashboard',
      'Leads',
      'Customers',
      'Orders',
      'Dispatch / Shipments',
      'QC / Inspection',
      'Payments',
      'Reports',
      'Data Import / Export',
      'User and Role Management',
      'System Settings',
      'Audit Logs',
    ]);
    expect(
      PERMISSION_CATALOGUE.filter((entry) => !entry.inClientSpec).map(
        (entry) => entry.module,
      ),
    ).toEqual(['documents']);
    expect(new Set(PERMISSION_MODULES).size).toBe(PERMISSION_MODULES.length);
  });

  it('accepts a grant the module offers', () => {
    expect(
      grantProblem({
        module: 'leads',
        actions: ['view', 'edit'],
        scope: 'OWN',
      }),
    ).toBeNull();
  });

  it.each([
    [
      { module: 'invoices', actions: ['view'], scope: 'ALL' },
      /not a permission module/,
    ],
    [
      { module: 'leads', actions: ['view', 'publish'], scope: 'ALL' },
      /not a permission action/,
    ],
    [
      { module: 'leads', actions: ['view'], scope: 'EVERYONE' },
      /not a data scope/,
    ],
    [
      { module: 'dashboard', actions: ['view', 'edit'], scope: 'ALL' },
      /does not offer "edit"/,
    ],
    [
      { module: 'customers', actions: ['view', 'approve'], scope: 'ALL' },
      /does not offer "approve"/,
    ],
    [
      { module: 'leads', actions: ['view'], scope: 'ASSIGNED' },
      /does not offer the ASSIGNED scope/,
    ],
    [
      { module: 'system-settings', actions: ['view'], scope: 'OWN' },
      /does not offer the OWN scope/,
    ],
    [{ module: 'leads', actions: [], scope: 'ALL' }, /grants no action/],
    [{ module: 'leads', actions: ['edit'], scope: 'ALL' }, /without View/],
    [{ module: 'leads', actions: ['view', 'view'], scope: 'ALL' }, /twice/],
  ])('rejects %j', (grant, message) => {
    expect(grantProblem(grant)).toMatch(message);
  });

  it('offers Assigned only on the records a shipment assignment can reach', () => {
    const assigned = PERMISSION_CATALOGUE.filter((entry) =>
      (entry.scopes as readonly string[]).includes('ASSIGNED'),
    ).map((entry) => entry.module);
    expect(assigned).toEqual(['orders', 'dispatch', 'qc']);
  });

  it('refuses, when the controller loads, a declaration the catalogue does not offer', () => {
    expect(isOffered('audit-logs', 'delete')).toBe(false);
    expect(() => RequirePermission('audit-logs', 'delete')).toThrow(
      /does not offer it/,
    );
    expect(() =>
      RequirePermission('ledgers' as PermissionModule, 'view'),
    ).toThrow(/does not offer it/);
  });
});

import { UserRole } from '../generated/prisma/client';
import type { ModuleGrant } from './permission-catalogue';

const DOCUMENTS: ModuleGrant = {
  module: 'documents',
  actions: ['view', 'create', 'edit', 'delete'],
  scope: 'OWN',
};

/**
 * Each internal role's permissions as its access stands today (B2A / ADR-0102): a role holds a
 * module action exactly when at least one route declaring it admits the role under the existing
 * @Roles() rules. View is added wherever another action is held (the catalogue requires it); no
 * route admits a role through that View alone, because the role rule still applies first.
 *
 * Every role row seeded by the migration, every built-in the seed creates and every custom role
 * created later starts from its base role's entry here, and an account without a usable role link
 * resolves to its internal role's entry. `route-permissions.integration.spec.ts` proves the table
 * against every route, and that the migration inserts exactly these rows (MIS excepted: see below).
 *
 * The scope records how today's filters treat the role. It is not applied yet: the filters still
 * follow the internal role. The client's own matrix (PDF page 2) is a B2B change that needs the
 * client's answers; nothing here anticipates it. The one exception is MIS (R1): a role nobody held,
 * given the client's read-only column, which the migration never stored and which applies only when
 * the coordinated mode enforces.
 */
export const DEFAULT_ROLE_PERMISSIONS: Readonly<
  Record<UserRole, readonly ModuleGrant[]>
> = {
  [UserRole.SUPERADMIN]: [
    { module: 'dashboard', actions: ['view'], scope: 'ALL' },
    {
      module: 'leads',
      actions: ['view', 'create', 'edit', 'delete', 'export'],
      scope: 'ALL',
    },
    { module: 'orders', actions: ['view', 'edit'], scope: 'ALL' },
    { module: 'dispatch', actions: ['view', 'create', 'edit'], scope: 'ALL' },
    { module: 'qc', actions: ['view', 'approve'], scope: 'ALL' },
    { module: 'payments', actions: ['view', 'edit'], scope: 'ALL' },
    { module: 'reports', actions: ['view', 'export'], scope: 'ALL' },
    {
      module: 'data-import-export',
      actions: ['view', 'create', 'export'],
      scope: 'ALL',
    },
    {
      module: 'user-management',
      actions: ['view', 'create', 'edit', 'delete'],
      scope: 'ALL',
    },
    {
      module: 'system-settings',
      actions: ['view', 'create', 'edit', 'delete'],
      scope: 'ALL',
    },
    { module: 'audit-logs', actions: ['view'], scope: 'ALL' },
    { ...DOCUMENTS, scope: 'ALL' },
  ],
  [UserRole.SALES_MANAGER]: [
    { module: 'dashboard', actions: ['view'], scope: 'TEAM' },
    {
      module: 'leads',
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'TEAM',
    },
    { module: 'orders', actions: ['view', 'edit'], scope: 'TEAM' },
    { module: 'reports', actions: ['view', 'export'], scope: 'TEAM' },
    {
      module: 'data-import-export',
      actions: ['view', 'create'],
      scope: 'TEAM',
    },
    // Pipeline stages (owner decision 2026-10-07), integrations read, lead custom fields.
    {
      module: 'system-settings',
      actions: ['view', 'create', 'edit', 'delete'],
      scope: 'ALL',
    },
    DOCUMENTS,
  ],
  [UserRole.SALES_AGENT]: [
    { module: 'dashboard', actions: ['view'], scope: 'OWN' },
    {
      module: 'leads',
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'OWN',
    },
    // Setting the delivery date of their own orders until QC verifies (Phase 2D).
    { module: 'orders', actions: ['view', 'edit'], scope: 'OWN' },
    { module: 'reports', actions: ['view', 'export'], scope: 'OWN' },
    {
      module: 'data-import-export',
      actions: ['view', 'create'],
      scope: 'OWN',
    },
    // The integrations list and creating a lead custom field (LEAD-05.1 "Add Column").
    { module: 'system-settings', actions: ['view', 'create'], scope: 'ALL' },
    DOCUMENTS,
  ],
  [UserRole.CUSTOMER_SERVICE_AGENT]: [
    { module: 'dashboard', actions: ['view'], scope: 'ALL' },
    {
      module: 'leads',
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'ALL',
    },
    { module: 'orders', actions: ['view'], scope: 'ALL' },
    { module: 'reports', actions: ['view', 'export'], scope: 'ALL' },
    {
      module: 'data-import-export',
      actions: ['view', 'create'],
      scope: 'ALL',
    },
    { module: 'system-settings', actions: ['view', 'create'], scope: 'ALL' },
    DOCUMENTS,
  ],
  [UserRole.MARKETING_ANALYST]: [
    { module: 'dashboard', actions: ['view'], scope: 'ALL' },
    {
      module: 'leads',
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'ALL',
    },
    { module: 'orders', actions: ['view'], scope: 'ALL' },
    { module: 'reports', actions: ['view', 'export'], scope: 'ALL' },
    {
      module: 'data-import-export',
      actions: ['view', 'create'],
      scope: 'ALL',
    },
    { module: 'system-settings', actions: ['view', 'create'], scope: 'ALL' },
    DOCUMENTS,
  ],
  [UserRole.LOGISTICS_MANAGER]: [
    { module: 'orders', actions: ['view', 'edit'], scope: 'ALL' },
    { module: 'dispatch', actions: ['view', 'create', 'edit'], scope: 'ALL' },
    // The delivery-partner (3PL) export.
    {
      module: 'data-import-export',
      actions: ['view', 'export'],
      scope: 'ALL',
    },
    DOCUMENTS,
  ],
  // Every order today (Q5 and owner decision O9 are open).
  [UserRole.LOGISTICS_EXECUTIVE]: [
    { module: 'orders', actions: ['view'], scope: 'ALL' },
    { module: 'dispatch', actions: ['view', 'create', 'edit'], scope: 'ALL' },
    {
      module: 'data-import-export',
      actions: ['view', 'export'],
      scope: 'ALL',
    },
    DOCUMENTS,
  ],
  // Orders: Delivered only, a status rule of the role rather than a scope.
  [UserRole.ACCOUNTS_EXECUTIVE]: [
    { module: 'orders', actions: ['view'], scope: 'ALL' },
    { module: 'payments', actions: ['view', 'edit'], scope: 'ALL' },
    DOCUMENTS,
  ],
  [UserRole.QC]: [
    { module: 'orders', actions: ['view'], scope: 'ALL' },
    { module: 'qc', actions: ['view', 'approve'], scope: 'ALL' },
    DOCUMENTS,
  ],
  // The client's MIS column (PDF p2; §3.8 "Read-only view of all modules"): View and Export on every
  // module it lists, Import / Export as Export only (CAT-1: neither the import screens nor import
  // itself until the client answers Q9), and no user management, settings or documents. Customers,
  // and the Export of orders, dispatch, QC, payments and the audit log, reach no route yet. MIS rows
  // are not stored, so the resolver serves these defaults; they take effect only when the
  // coordinated mode enforces (R1, A1).
  [UserRole.MIS]: [
    { module: 'dashboard', actions: ['view'], scope: 'ALL' },
    { module: 'leads', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'customers', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'orders', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'dispatch', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'qc', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'payments', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'reports', actions: ['view', 'export'], scope: 'ALL' },
    { module: 'data-import-export', actions: ['export'], scope: 'ALL' },
    { module: 'audit-logs', actions: ['view', 'export'], scope: 'ALL' },
  ],
};

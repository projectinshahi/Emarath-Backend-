/**
 * The permission catalogue (client "CRM Users and Permissions", B2A / ADR-0102): the modules a role
 * permission names, the six actions, the four data scopes, and which actions and scopes each
 * module offers. It is the one list the decorators, the guard, the default permissions, the
 * migration's CHECK constraints and the frontend all follow.
 *
 * The twelve client modules are the PDF's page-2 rows. `documents` is the one existing Emarath
 * feature the PDF does not name; it is listed so today's Documents access can be represented, and
 * flagged `inClientSpec: false` until the client places it. A module offers an action or scope
 * only where the PDF uses it (or where today's access needs it — system settings delete), so no
 * meaningless combination can be stored.
 */
export const PERMISSION_ACTIONS = [
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'export',
] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/** OWN = created by or assigned to the user; TEAM = the user's team; ASSIGNED = assigned shipments. */
export const PERMISSION_SCOPES = ['OWN', 'TEAM', 'ASSIGNED', 'ALL'] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

interface CatalogueEntry {
  module: string;
  label: string;
  inClientSpec: boolean;
  actions: readonly PermissionAction[];
  scopes: readonly PermissionScope[];
}

const EVERY_ACTION = PERMISSION_ACTIONS;
const RECORD_SCOPES = ['OWN', 'TEAM', 'ALL'] as const;
const ORDER_SCOPES = ['OWN', 'TEAM', 'ASSIGNED', 'ALL'] as const;

export const PERMISSION_CATALOGUE = [
  {
    module: 'dashboard',
    label: 'Dashboard',
    inClientSpec: true,
    actions: ['view'],
    scopes: RECORD_SCOPES,
  },
  {
    module: 'leads',
    label: 'Leads',
    inClientSpec: true,
    actions: EVERY_ACTION,
    scopes: RECORD_SCOPES,
  },
  {
    module: 'customers',
    label: 'Customers',
    inClientSpec: true,
    actions: ['view', 'create', 'edit', 'delete', 'export'],
    scopes: RECORD_SCOPES,
  },
  {
    module: 'orders',
    label: 'Orders',
    inClientSpec: true,
    actions: EVERY_ACTION,
    scopes: ORDER_SCOPES,
  },
  {
    module: 'dispatch',
    label: 'Dispatch / Shipments',
    inClientSpec: true,
    actions: EVERY_ACTION,
    scopes: ORDER_SCOPES,
  },
  {
    module: 'qc',
    label: 'QC / Inspection',
    inClientSpec: true,
    actions: EVERY_ACTION,
    scopes: ['TEAM', 'ASSIGNED', 'ALL'],
  },
  {
    module: 'payments',
    label: 'Payments',
    inClientSpec: true,
    actions: EVERY_ACTION,
    scopes: RECORD_SCOPES,
  },
  {
    module: 'reports',
    label: 'Reports',
    inClientSpec: true,
    actions: ['view', 'create', 'export'],
    scopes: RECORD_SCOPES,
  },
  {
    module: 'data-import-export',
    label: 'Data Import / Export',
    inClientSpec: true,
    actions: ['view', 'create', 'export'],
    scopes: RECORD_SCOPES,
  },
  {
    module: 'user-management',
    label: 'User and Role Management',
    inClientSpec: true,
    actions: ['view', 'create', 'edit', 'delete'],
    scopes: ['ALL'],
  },
  {
    module: 'system-settings',
    label: 'System Settings',
    inClientSpec: true,
    actions: ['view', 'create', 'edit', 'delete'],
    scopes: ['ALL'],
  },
  {
    module: 'audit-logs',
    label: 'Audit Logs',
    inClientSpec: true,
    actions: ['view', 'export'],
    scopes: ['ALL'],
  },
  {
    module: 'documents',
    label: 'Documents',
    inClientSpec: false,
    actions: ['view', 'create', 'edit', 'delete'],
    scopes: ['OWN', 'ALL'],
  },
] as const satisfies readonly CatalogueEntry[];

export type PermissionModule = (typeof PERMISSION_CATALOGUE)[number]['module'];

export const PERMISSION_MODULES: readonly PermissionModule[] =
  PERMISSION_CATALOGUE.map((entry) => entry.module);

/** One module of a permission set: which actions, over which records. */
export interface ModuleGrant {
  module: PermissionModule;
  actions: readonly PermissionAction[];
  scope: PermissionScope;
}

function entryFor(module: string): CatalogueEntry | undefined {
  return (PERMISSION_CATALOGUE as readonly CatalogueEntry[]).find(
    (entry) => entry.module === module,
  );
}

/** Whether the catalogue offers `action` on `module`. */
export function isOffered(module: string, action: string): boolean {
  return (
    entryFor(module)?.actions.includes(action as PermissionAction) ?? false
  );
}

/** The one module whose Export may be granted without View (CAT-1). */
const EXPORT_ONLY_MODULE: PermissionModule = 'data-import-export';

/**
 * Why a grant cannot be stored, or null when it can: an unknown module, action or scope, an action
 * or scope the module does not offer, no action at all, or an action without View. Every action the
 * PDF grants comes with V, except its export-only Data Import / Export cells ("X (finance)",
 * "X (logistics)", "X (sales)"): that module alone may hold Export without View (CAT-1, owner
 * decision 2026-11-07), because its View is the lead-import screens.
 */
export function grantProblem(grant: {
  module: string;
  actions: readonly string[];
  scope: string;
}): string | null {
  const entry = entryFor(grant.module);
  if (!entry) return `"${grant.module}" is not a permission module.`;
  for (const action of grant.actions) {
    if (!(PERMISSION_ACTIONS as readonly string[]).includes(action)) {
      return `"${action}" is not a permission action.`;
    }
    if (!entry.actions.includes(action as PermissionAction)) {
      return `${entry.label} does not offer "${action}".`;
    }
  }
  if (!(PERMISSION_SCOPES as readonly string[]).includes(grant.scope)) {
    return `"${grant.scope}" is not a data scope.`;
  }
  if (!entry.scopes.includes(grant.scope as PermissionScope)) {
    return `${entry.label} does not offer the ${grant.scope} scope.`;
  }
  if (grant.actions.length === 0) return `${entry.label} grants no action.`;
  const exportOnly =
    grant.module === EXPORT_ONLY_MODULE &&
    grant.actions.every((action) => action === 'export');
  if (!grant.actions.includes('view') && !exportOnly) {
    return `${entry.label} grants an action without View.`;
  }
  if (new Set(grant.actions).size !== grant.actions.length) {
    return `${entry.label} lists an action twice.`;
  }
  return null;
}

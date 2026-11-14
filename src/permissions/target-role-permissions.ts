import { UserRole } from '../generated/prisma/client';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import type { ModuleGrant, PermissionModule } from './permission-catalogue';

/**
 * Phase 2 target grants for the built-in roles: a PROPOSAL (GRANT-SRC option A, ADR-0103 draft),
 * read by nothing at runtime. The resolver keeps using today's defaults and stored rows until the
 * owner approves the generated comparison (`target-permission-diff.integration.spec.ts`).
 *
 * Built from today's defaults, so every cell an open question holds keeps today's grant exactly.
 * Only the cells below change; each names the decision that sets it. Deliberately not here:
 * - BDM: the role does not exist (BDM-IMPL deferred) and holds nothing until approved (BDM-HOLD).
 * - Sales Manager, Customer Service, Marketing Analyst: held whole (client Q1 follow-up, Q2).
 * - Admin's whole catalogue (ADM-1): a resolver rule, not a grant change; no route is affected.
 * - Approve, Customers, finance fields, assignment, dashboards by family: held (Q6, Q10, Q16, ...).
 */
export interface TargetChange {
  role: UserRole;
  module: PermissionModule;
  /** The module's new grant; `null` removes it. */
  grant: Omit<ModuleGrant, 'module'> | null;
  /** The approved decision behind the change. */
  decision: string;
}

export const TARGET_CHANGES: readonly TargetChange[] = [
  {
    role: UserRole.SALES_AGENT,
    module: 'data-import-export',
    grant: null,
    decision:
      'Client item 6 (Q12 option B): Agents export their own records only; no import',
  },
  {
    role: UserRole.SALES_AGENT,
    module: 'orders',
    grant: { actions: ['view', 'create', 'edit'], scope: 'OWN' },
    decision:
      'PDF p2 Agents Orders "V C (Own)" + client item 10 (N1 option C); Edit kept as today (AGT-REST)',
  },
  {
    role: UserRole.SALES_AGENT,
    module: 'dispatch',
    grant: { actions: ['view'], scope: 'OWN' },
    decision: 'PDF p2 Agents Dispatch "V (Own)"',
  },
  {
    role: UserRole.LOGISTICS_MANAGER,
    module: 'payments',
    grant: { actions: ['view'], scope: 'ALL' },
    decision:
      'PDF p2 Log. Manager Payments "V" + client item 4 (Q4 option B); scope as its orders today (Q20 open)',
  },
  {
    role: UserRole.LOGISTICS_MANAGER,
    module: 'qc',
    grant: { actions: ['view'], scope: 'ALL' },
    decision:
      'PDF p2 Log. Manager QC "V" and §3.3 "View QC status before dispatch"',
  },
  {
    role: UserRole.LOGISTICS_MANAGER,
    module: 'data-import-export',
    grant: { actions: ['export'], scope: 'ALL' },
    decision:
      'PDF p2 Log. Manager Import/Export "X (logistics)"; export-only (owner CAT-1)',
  },
  {
    role: UserRole.LOGISTICS_EXECUTIVE,
    module: 'qc',
    grant: { actions: ['view'], scope: 'ALL' },
    decision:
      'PDF p2 Log. Executive QC "V"; scope as its orders today (Q5 open)',
  },
  {
    role: UserRole.QC,
    module: 'dispatch',
    grant: { actions: ['view'], scope: 'ALL' },
    decision: 'PDF p2 QC Dispatch "V"; scope as its orders today (Q25 open)',
  },
  {
    role: UserRole.ACCOUNTS_EXECUTIVE,
    module: 'dispatch',
    grant: { actions: ['view'], scope: 'ALL' },
    decision:
      'PDF p2 Accounts Dispatch "V" + client item 3 (Q3 option C, Delivered part); Closed held',
  },
  {
    role: UserRole.MIS,
    module: 'reports',
    grant: { actions: ['view', 'create', 'export'], scope: 'ALL' },
    decision:
      'Client item 5 (Q9 option D = B + C): MIS creates, saves and schedules reports',
  },
];

function applyChanges(
  role: UserRole,
  base: readonly ModuleGrant[],
): readonly ModuleGrant[] {
  let grants = [...base];
  for (const change of TARGET_CHANGES.filter((c) => c.role === role)) {
    grants = grants.filter((grant) => grant.module !== change.module);
    if (change.grant) grants.push({ module: change.module, ...change.grant });
  }
  return grants;
}

export const TARGET_ROLE_PERMISSIONS: Readonly<
  Record<UserRole, readonly ModuleGrant[]>
> = Object.fromEntries(
  Object.values(UserRole).map((role) => [
    role,
    applyChanges(role, DEFAULT_ROLE_PERMISSIONS[role] ?? []),
  ]),
) as Record<UserRole, readonly ModuleGrant[]>;

import { UserRole } from '../generated/prisma/client';
import {
  PERMISSION_CATALOGUE,
  type PermissionModule,
} from './permission-catalogue';

/**
 * The parts of the client's permission matrix still waiting for an answer, cell by cell, copied
 * from the Phase 2 target matrix (`project-docs/implementation/PHASE-2-TARGET-MATRIX-DRAFT-2026-11-11.md`
 * §3 and §5, "H (…)" parts and the ORD-D / engineering-check rows of §4), the open-decisions
 * register (Q11) and the GRANT-SRC decision summary §6 (MIS activation). Copied, not interpreted:
 * a cell those documents leave unmarked has no entry. Only the
 * access review reads this, to flag them; nothing grants or refuses from it. Change it only when
 * that matrix changes. BDM has no entry because the role does not exist yet (BDM-IMPL).
 */
const WHOLE_ROLE: Partial<Record<UserRole, string>> = {
  [UserRole.SALES_MANAGER]: 'Whole role: H (Q1 follow-up)',
  [UserRole.CUSTOMER_SERVICE_AGENT]: 'Whole role: H (Q2)',
  [UserRole.MARKETING_ANALYST]: 'Whole role: H (Q2)',
  [UserRole.MIS]: 'Activation: awaiting approval',
};

const NO_HARD_DELETE = 'Delete: no hard delete (ORD-D); client Q24 open';

const CELLS: Partial<
  Record<UserRole, Partial<Record<PermissionModule, string>>>
> = {
  [UserRole.SUPERADMIN]: {
    leads: 'Approve: H (Q6)',
    orders: `${NO_HARD_DELETE}; Approve: H (Q6, Q7)`,
    dispatch: `${NO_HARD_DELETE}; Approve: H (Q33)`,
    qc: NO_HARD_DELETE,
    payments: `${NO_HARD_DELETE}; Create, Approve, Export: H (Q30, Q31)`,
  },
  [UserRole.ACCOUNTS_EXECUTIVE]: {
    dashboard: 'H (Q16)',
    customers: 'H (Q10, Q34)',
    orders: 'Closed: H (Q3)',
    dispatch: 'Closed: H (Q3)',
    qc: 'QC status on orders: H (Q27)',
    payments: 'Create, Approve, Export: H (Q30, Q7b); Closed: H (Q3)',
    reports: 'H (Q16)',
    'data-import-export': 'H (Q30; scope per Q3)',
  },
  [UserRole.LOGISTICS_MANAGER]: {
    dashboard: 'View not encoded until Q16; figures: H (Q16)',
    orders: 'Approve: H (Q6); scope: H (Q20); fields: H (Q28)',
    dispatch: 'Approve: H (Q6, Q33); scope: H (Q20)',
    payments: 'Scope: H (Q20)',
    reports: 'H (Q16)',
  },
  [UserRole.LOGISTICS_EXECUTIVE]: {
    dashboard: 'H (Q5, Q16)',
    orders: 'H (Q5, O9, Q26, Q28)',
    dispatch: 'H (Q5, Q29)',
    reports: 'H (Q16, Q5)',
    'data-import-export': 'H (Q22)',
  },
  [UserRole.QC]: {
    dashboard: 'H (Q16)',
    orders: 'Scope: H (Q25)',
    dispatch: 'Scope: H (Q25)',
    qc: "Create, Edit, Approve: H (Q18, Q6), today's verify/reject (Approve) stays; scope: H (Q25)",
    reports: 'H (Q16)',
  },
  [UserRole.SALES_AGENT]: {
    leads: 'Own = created by or assigned to: H (Q11)',
    orders: 'Edit: H (AGT-REST)',
    qc: 'QC status on orders: H (Q27, AGT-QC)',
    reports: 'Each export returns only own records: engineering check open',
    'system-settings': 'H (AGT-REST)',
  },
  [UserRole.MIS]: {
    'data-import-export': 'View, Create: H (Q9, import data)',
    'audit-logs': 'Metadata: H (AUD-M)',
  },
};

/** Every role's open part of a module, unless its own cell says more. */
const EVERY_ROLE: Partial<Record<PermissionModule, string>> = {
  customers: 'H (Q10)',
};

/** What is still open about `module` for `role`, or null when the matrix holds nothing there. */
export function openDecisions(
  role: UserRole,
  module: PermissionModule,
): string | null {
  const parts = [
    WHOLE_ROLE[role],
    CELLS[role]?.[module] ?? EVERY_ROLE[module],
    PERMISSION_CATALOGUE.find((entry) => entry.module === module)
      ?.inClientSpec === false
      ? 'Not in the client matrix'
      : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join('; ') : null;
}

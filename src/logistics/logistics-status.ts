import { LogisticsStatus } from '../generated/prisma/client';
import { AuditAction } from '../audit/audit-events';

/**
 * The Logistics state machine (ADR-0085 B12, settled by the client clarifications of
 * 2026-09-23 and 2026-10-01).
 *
 * One table, read by the service and by the tests, so a transition cannot exist in code
 * without appearing here. Every move is a conditional update from the exact status the service
 * read — `WHERE id = ? AND status = <read>`, taken only when `from` allows it — so a stale or
 * illegal request updates no row and is answered with a 409 naming the status the order is
 * actually in; nothing else can put an order into a state this table does not allow.
 *
 * What the client decided:
 * - CD-2: a rejected order is **not** replaced. It returns to INITIAL through `RESUBMIT` and is
 *   checked again, so one lead never has two orders.
 * - CD-3: cancellation is allowed only after dispatch. INITIAL and QC_VERIFIED cannot cancel.
 * - CD-4: RTO is a status of its own, reached only from DISPATCHED.
 * - Q6 (2026-10-01): an RTO order later moves to CANCELLED, so RTO is no longer terminal.
 * - Q8 (2026-10-01): once CANCELLED, an order cannot move to any other status.
 *
 * DELIVERED and CANCELLED have no outgoing transition: they are terminal.
 */
export type LogisticsAction =
  | 'QC_VERIFY'
  | 'QC_REJECT'
  | 'RESUBMIT'
  | 'DISPATCH'
  | 'DELIVER'
  | 'CANCEL'
  | 'RTO';

export interface LogisticsTransition {
  /** The statuses the action may be applied from; anything else is a 409. */
  from: LogisticsStatus[];
  to: LogisticsStatus;
  /** The audit action recorded on the order (ADR-0085 B14). */
  action: AuditAction;
}

export const LOGISTICS_TRANSITIONS: Record<
  LogisticsAction,
  LogisticsTransition
> = {
  QC_VERIFY: {
    from: [LogisticsStatus.INITIAL],
    to: LogisticsStatus.QC_VERIFIED,
    action: 'QC_VERIFIED',
  },
  QC_REJECT: {
    from: [LogisticsStatus.INITIAL],
    to: LogisticsStatus.QC_REJECTED,
    action: 'QC_REJECTED',
  },
  // CD-2's "the same order returns to the Lead pipeline": a controlled action, never an
  // arbitrary status edit, and the only way out of QC_REJECTED.
  RESUBMIT: {
    from: [LogisticsStatus.QC_REJECTED],
    to: LogisticsStatus.INITIAL,
    action: 'RESUBMITTED',
  },
  DISPATCH: {
    from: [LogisticsStatus.QC_VERIFIED],
    to: LogisticsStatus.DISPATCHED,
    action: 'DISPATCHED',
  },
  DELIVER: {
    from: [LogisticsStatus.DISPATCHED],
    to: LogisticsStatus.DELIVERED,
    action: 'DELIVERED',
  },
  // Q6: an RTO order is closed by cancelling it — the only way out of RTO.
  CANCEL: {
    from: [LogisticsStatus.DISPATCHED, LogisticsStatus.RTO],
    to: LogisticsStatus.CANCELLED,
    action: 'CANCELLED',
  },
  RTO: {
    from: [LogisticsStatus.DISPATCHED],
    to: LogisticsStatus.RTO,
    action: 'RTO',
  },
};

/** The statuses nothing can leave — every action's `from` list excludes them. */
export const TERMINAL_STATUSES: readonly LogisticsStatus[] = [
  LogisticsStatus.DELIVERED,
  LogisticsStatus.CANCELLED,
];

/**
 * Changes to an order that are not status moves, and the statuses they may be made in.
 *
 * - EDIT (Q5): the Logistics Manager corrects a QC-verified order's own data. The order stays
 *   QC_VERIFIED — it does not go back to QC — and the lead is not touched.
 * - ADD_AWB (client, 2026-11-20, answer 2.3: the AWB is generated only after dispatch): the roles
 *   that dispatch enter the tracking number of a dispatched order that has none yet. Once it has
 *   one, a change is the correction below. Provisional who and when, pending follow-up A1.
 * - RECORD_ATTEMPT (client, 2026-11-20, answer 2.4: a shipment is cancelled after three attempts
 *   after dispatch): a delivery that did not succeed, recorded on a dispatched order. It never
 *   moves the status — reaching three is shown, and the cancellation stays a person's action,
 *   until the client says whether the third attempt should cancel by itself (follow-up D2).
 * - CORRECT_AWB (Q9): after dispatch the Logistics Manager may correct the tracking number.
 *   "After dispatch" is read literally: every status an order can only have reached through
 *   DISPATCHED. That reading is provisional, pending open client question Q16 (only while
 *   DISPATCHED, or after Delivered / RTO / Cancelled too?); the answer changes this list only.
 * - SET_DELIVERY_DATE (Phase 2D, ADR-0094): Sales sets or clears the requested delivery day
 *   until QC verifies the order. From QC_VERIFIED the Logistics Manager's EDIT owns the date, and
 *   from dispatch nobody changes it. Provisional default P2, pending open client question D4.
 * - CORRECT_DELIVERY_DATE (client, 2026-10-17: Logistics needs a controlled way to correct the
 *   date): the Logistics team re-dates an order QC has verified, before or after dispatch, with a
 *   reason. Delivered, Cancelled and RTO orders are history, and how they are dated is undecided.
 */
export type OrderEdit =
  | 'EDIT'
  | 'ADD_AWB'
  | 'CORRECT_AWB'
  | 'RECORD_ATTEMPT'
  | 'SET_DELIVERY_DATE'
  | 'CORRECT_DELIVERY_DATE';

/**
 * How many failed delivery attempts the client's rule allows before the shipment is cancelled
 * (2026-11-20, answer 2.4). Reaching it is flagged on the order; it closes nothing by itself.
 */
export const DELIVERY_ATTEMPT_LIMIT = 3;

export const ORDER_EDIT_STATUSES: Readonly<
  Record<OrderEdit, readonly LogisticsStatus[]>
> = {
  EDIT: [LogisticsStatus.QC_VERIFIED],
  ADD_AWB: [LogisticsStatus.DISPATCHED],
  RECORD_ATTEMPT: [LogisticsStatus.DISPATCHED],
  CORRECT_AWB: [
    LogisticsStatus.DISPATCHED,
    LogisticsStatus.DELIVERED,
    LogisticsStatus.RTO,
    LogisticsStatus.CANCELLED,
  ],
  SET_DELIVERY_DATE: [LogisticsStatus.INITIAL, LogisticsStatus.QC_REJECTED],
  CORRECT_DELIVERY_DATE: [
    LogisticsStatus.QC_VERIFIED,
    LogisticsStatus.DISPATCHED,
  ],
};

/**
 * The lead stage a QC rejection puts the lead into (CD-1): the stage the client already uses.
 * Not a new stage, and the existing one is never renamed — `RESERVED_STAGE_NAMES` keeps both
 * this and `WON` from being renamed away under the workflow's feet.
 */
export const QC_REJECTED_LEAD_STATUS = 'QC NOT APPROVED';

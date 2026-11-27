import { CallDirection, CallOutcome } from '../generated/prisma/client';

/**
 * 3CX's four call types, in the order the client approved (answer Q09.3, 2026-11-26) — the
 * same four the Call Status settings list. Not the Call Tracking settings' "Call Type"
 * (`CALL_TYPES` there), which names the telephony provider.
 */
export const THREECX_CALL_TYPES = [
  { key: 'INBOUND', label: 'INBOUND' },
  { key: 'MISSED', label: 'MISSED' },
  { key: 'OUTBOUND', label: 'OUTBOUND' },
  { key: 'NOT_ANSWERED', label: 'NOT ANSWERED' },
] as const;

export type CallTypeKey = (typeof THREECX_CALL_TYPES)[number]['key'];

/**
 * A stored call's type: its direction, and whether it was answered. A stored NO_ANSWER or
 * BUSY is not answered, so every call has exactly one type and no call row changes.
 */
export function callTypeOf(
  direction: CallDirection,
  outcome: CallOutcome,
): CallTypeKey {
  const answered = outcome === CallOutcome.ANSWERED;
  if (direction === CallDirection.INBOUND) {
    return answered ? 'INBOUND' : 'MISSED';
  }
  return answered ? 'OUTBOUND' : 'NOT_ANSWERED';
}

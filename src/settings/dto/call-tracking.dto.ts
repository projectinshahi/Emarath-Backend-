import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** The `app_settings` rows this module owns. */
export const CALL_TRACKING_GENERAL_KEY = 'callTracking.general';
export const CALL_TRACKING_STATUSES_KEY = 'callTracking.callStatuses';

/**
 * The reference shows the product's own name selected in both Call Type fields
 * ("Workpex"), rebranded here as the one thing CLAUDE.md §1 allows to differ.
 *
 * It never shows either dropdown open, so this is the only option evidence exists for.
 * A second provider is one entry in this array — the value is validated against it on
 * both sides, so nothing drifts when one arrives (ADR-0070).
 */
export const CALL_TYPES = ['EMARATH'] as const;
export type CallType = (typeof CALL_TYPES)[number];

/** Both options are captured, in the reference's own order. */
export const CALL_PROVIDER_MODES = ['TOTAL_CALLS', 'UNIQUE_CALLS'] as const;
export type CallProviderMode = (typeof CALL_PROVIDER_MODES)[number];

export interface CallTrackingGeneralSettings {
  /** Null when the reference's clear × is used; the fields are clearable. */
  outgoingCallType: CallType | null;
  incomingCallType: CallType | null;
  callProviderMode: CallProviderMode | null;
}

/** The reference's own state: both call types set, provider mode on Unique Calls. */
export const CALL_TRACKING_GENERAL_DEFAULTS: CallTrackingGeneralSettings = {
  outgoingCallType: 'EMARATH',
  incomingCallType: 'EMARATH',
  callProviderMode: 'UNIQUE_CALLS',
};

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Every field is sent on every save — the row is replaced wholesale, as the other
 * settings screens are. `null` is a value here, not an omission: each control carries a
 * clear ×, so "no call type chosen" has to be expressible.
 */
export class UpdateCallTrackingGeneralDto {
  @IsIn([...CALL_TYPES, null], {
    message: 'Choose an outgoing call type from the list.',
  })
  outgoingCallType!: CallType | null;

  @IsIn([...CALL_TYPES, null], {
    message: 'Choose an incoming call type from the list.',
  })
  incomingCallType!: CallType | null;

  @IsIn([...CALL_PROVIDER_MODES, null], {
    message: 'Call Provider Mode must be Total Calls or Unique Calls.',
  })
  callProviderMode!: CallProviderMode | null;
}

// ---------------------------------------------------------------------------------------

/**
 * 3CX's four call types, in the order the client approved (answer Q09.3, 2026-11-26). They
 * replace the six Workpex dial statuses (ANSWERED, BUSY, NO ANSWER, CONGESTION, CHAN UN AVAIL,
 * CANCEL) that 3CX never reports (ADR-0070 revision).
 *
 * Each is a direction and an outcome of the stored `Call` — no call row changes:
 * - INBOUND = inbound + ANSWERED;   MISSED = inbound, not answered (NO_ANSWER or BUSY);
 * - OUTBOUND = outbound + ANSWERED; NOT_ANSWERED = outbound, not answered (NO_ANSWER or BUSY).
 *
 * This screen renames what the four are *called*; custom names saved for the six retired
 * statuses are not carried over (their meaning differs) and stay in the stored row unread.
 *
 * `key` is the immutable call type. `defaultName` is what a custom name starts as.
 */
export const CALL_PROVIDER_STATUSES = [
  { key: 'INBOUND', defaultName: 'INBOUND' },
  { key: 'MISSED', defaultName: 'MISSED' },
  { key: 'OUTBOUND', defaultName: 'OUTBOUND' },
  { key: 'NOT_ANSWERED', defaultName: 'NOT ANSWERED' },
] as const;

export type CallProviderStatusKey =
  (typeof CALL_PROVIDER_STATUSES)[number]['key'];

export const CALL_PROVIDER_STATUS_KEYS: readonly string[] =
  CALL_PROVIDER_STATUSES.map((status) => status.key);

/** Long enough for a real company label, bounded like every other name in the schema. */
export const MAX_CUSTOM_STATUS_NAME = 60;

export interface CallStatusRow {
  /** The provider status. Immutable: the reference's first column has no edit control. */
  providerStatus: CallProviderStatusKey;
  defaultName: string;
  customName: string;
}

/** Untouched, every custom name is its default — exactly what the reference shows. */
export const CALL_STATUS_DEFAULTS: CallStatusRow[] = CALL_PROVIDER_STATUSES.map(
  (status) => ({
    providerStatus: status.key,
    defaultName: status.defaultName,
    customName: status.defaultName,
  }),
);

/** One row's editable half. The provider status travels in the path, never the body. */
export class UpdateCallStatusDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Custom Status Name is required.' })
  @MaxLength(MAX_CUSTOM_STATUS_NAME)
  customName!: string;
}

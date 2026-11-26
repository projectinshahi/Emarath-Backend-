import { registerAs } from '@nestjs/config';

/**
 * DoubleTick WhatsApp API configuration (DoubleTick integration, S1). Its own `doubletick`
 * namespace, read via `ConfigService.getOrThrow<DoubleTickConfig>('doubletick')`, so application
 * code never reads `process.env` directly (CLAUDE §5).
 *
 * DoubleTick is optional. Without `DOUBLETICK_API_KEY` the server starts with it off: every
 * DoubleTick route answers 503 and the composer keeps its `wa.me` hand-off. With it,
 * `DOUBLETICK_WABA_NUMBER` is required — the one confirmed Emarath sender (client answers
 * 2.2/2.3), digits with country code — and the app refuses to boot without it. Messages are
 * never sent from any other channel the account holds.
 *
 * The key is the DoubleTick Public API key, sent as the `Authorization` header as issued. No
 * error here ever repeats it.
 */
export type DoubleTickConfig =
  { enabled: false } | { enabled: true; apiKey: string; wabaNumber: string };

/** The API origin from DoubleTick's documentation. Fixed: the key must never go anywhere else. */
export const DOUBLETICK_BASE_URL = 'https://public.doubletick.io';

/** What a request header value can carry: printable ASCII, so no line break or curly quote. */
const HEADER_SAFE = /^[\x20-\x7E]+$/;

export default registerAs('doubletick', (): DoubleTickConfig => {
  const apiKey = process.env.DOUBLETICK_API_KEY?.trim();
  if (!apiKey) return { enabled: false };
  if (!HEADER_SAFE.test(apiKey)) {
    throw new Error(
      'DOUBLETICK_API_KEY must be printable ASCII on one line, since it is sent as a request header.',
    );
  }
  // Trimmed before the "+" is dropped, so " +971…" is read as the number it is.
  const wabaNumber = (process.env.DOUBLETICK_WABA_NUMBER ?? '')
    .trim()
    .replace(/^\+/, '');
  if (!/^\d{10,15}$/.test(wabaNumber)) {
    throw new Error(
      'DOUBLETICK_WABA_NUMBER must be set when DOUBLETICK_API_KEY is set: the sending WhatsApp number, digits with country code (e.g. 971564969003).',
    );
  }
  return { enabled: true, apiKey, wabaNumber };
});

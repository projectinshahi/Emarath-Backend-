/**
 * The key two calls share when they reached the same number (client answer Q09.1, 2026-11-26:
 * Unique Calls count distinct phone numbers). Digits only, with a leading international "00"
 * dropped, so "+971 50-123 4567", "00971501234567" and "971501234567" are one number.
 *
 * A national "0…" form stays distinct from its international form: joining them needs the
 * default country's dial code, which the backend does not hold (3CX A1 plan §6). A value with
 * no digit at all ("anonymous") keys on itself, so it still counts once.
 */
export function phoneKey(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^00/, '');
  return digits || raw.trim().toLowerCase();
}

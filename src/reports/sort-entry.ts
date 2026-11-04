/**
 * A report's sort-table entry for the `sort` query value, or undefined for the default order.
 * `sort` is any string the client sends, so only the table's own keys count: `__proto__` or
 * `hasOwnProperty` would otherwise resolve to an inherited member, and the report would answer
 * 500 instead of falling back to its default order.
 */
export function sortEntry<T>(
  table: Readonly<Record<string, T>>,
  key: string | undefined,
): T | undefined {
  return key && Object.hasOwn(table, key) ? table[key] : undefined;
}

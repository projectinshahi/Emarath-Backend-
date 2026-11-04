import { sortEntry } from './sort-entry';

describe('sortEntry', () => {
  const byName = () => 'by name';
  const TABLE: Record<string, () => string> = { name: byName };

  it('returns the entry for a key the table owns', () => {
    expect(sortEntry(TABLE, 'name')).toBe(byName);
  });

  it('falls back to the default order for no key or an unknown one', () => {
    expect(sortEntry(TABLE, undefined)).toBeUndefined();
    expect(sortEntry(TABLE, '')).toBeUndefined();
    expect(sortEntry(TABLE, 'amount')).toBeUndefined();
  });

  it.each([
    '__proto__',
    'constructor',
    'hasOwnProperty',
    'toString',
    'valueOf',
  ])('never resolves the inherited member %s', (key) => {
    expect(sortEntry(TABLE, key)).toBeUndefined();
  });
});

import { phoneKey } from './phone-key';

describe('phoneKey', () => {
  it('gives one key to every way of writing the same international number', () => {
    const forms = [
      '+971 50-123 4567',
      '+971501234567',
      '00971501234567',
      '971501234567',
      ' (971) 50.123.4567 ',
    ];
    expect(new Set(forms.map(phoneKey))).toEqual(new Set(['971501234567']));
  });

  it('keeps a national 0… form apart: there is no dial code to join it with', () => {
    expect(phoneKey('0501234567')).not.toBe(phoneKey('971501234567'));
  });

  it('keys a value without digits on itself, so it still counts once', () => {
    expect(phoneKey(' Anonymous ')).toBe('anonymous');
    expect(phoneKey('anonymous')).toBe(phoneKey('ANONYMOUS'));
  });
});

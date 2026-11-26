import doubletickConfig from './doubletick.config';

/* DoubleTick is optional: off without a key, and never on without the one sending number. */
describe('doubletick config', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const load = (env: Record<string, string | undefined>) => {
    delete process.env.DOUBLETICK_API_KEY;
    delete process.env.DOUBLETICK_WABA_NUMBER;
    Object.assign(process.env, env);
    return doubletickConfig();
  };

  it('is off without a key', () => {
    expect(load({})).toEqual({ enabled: false });
  });

  it('is on with a key and the sending number, the "+" dropped', () => {
    expect(
      load({
        DOUBLETICK_API_KEY: ' key_abc ',
        DOUBLETICK_WABA_NUMBER: '+971564969003',
      }),
    ).toEqual({ enabled: true, apiKey: 'key_abc', wabaNumber: '971564969003' });
  });

  it('reads a number padded with spaces before its "+" (F9)', () => {
    expect(
      load({
        DOUBLETICK_API_KEY: 'key_abc',
        DOUBLETICK_WABA_NUMBER: '  +971564969003 ',
      }),
    ).toEqual({ enabled: true, apiKey: 'key_abc', wabaNumber: '971564969003' });
  });

  it('refuses to boot with a key but no valid sending number, without repeating the key', () => {
    expect(() => load({ DOUBLETICK_API_KEY: 'key_secret' })).toThrow(
      /DOUBLETICK_WABA_NUMBER must be set/,
    );
    try {
      load({ DOUBLETICK_API_KEY: 'key_secret', DOUBLETICK_WABA_NUMBER: 'abc' });
    } catch (error) {
      expect((error as Error).message).not.toContain('key_secret');
    }
  });

  it('refuses a key that cannot be a header value', () => {
    expect(() =>
      load({
        DOUBLETICK_API_KEY: 'key\nx',
        DOUBLETICK_WABA_NUMBER: '971564969003',
      }),
    ).toThrow(/printable ASCII/);
  });
});

import { randomBytes } from 'node:crypto';
import tawseelConfig from './tawseel.config';

/*
  Tawseel is off until its base URL is set; once it is, the app refuses to boot without the key and
  password, or with a base URL a credential header should not be sent to. No error repeats a value.
*/

const KEYS = ['TAWSEEL_BASE_URL', 'TAWSEEL_API_KEY', 'TAWSEEL_PASSWORD'];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

function setEnv(vars: Record<string, string>): void {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, vars);
}

afterAll(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/**
 * A fresh value each run, with the characters a `.env` file mangles: nothing secret-looking is
 * written into this file.
 */
const credential = () => `t#$@${randomBytes(8).toString('hex')}`;

const BASE_URL = 'https://tawseel.example.test';

/** The message `tawseelConfig()` refuses with; fails the test if it boots instead. */
function refusal(): string {
  try {
    tawseelConfig();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the config to refuse');
}

describe('tawseel config', () => {
  it('is off when TAWSEEL_BASE_URL is unset or blank, whatever else is set', () => {
    setEnv({});
    expect(tawseelConfig()).toEqual({ enabled: false });
    setEnv({
      TAWSEEL_BASE_URL: '   ',
      TAWSEEL_API_KEY: credential(),
      TAWSEEL_PASSWORD: credential(),
    });
    expect(tawseelConfig()).toEqual({ enabled: false });
  });

  it('is on with an https origin and both credentials, which are kept as set', () => {
    const apiKey = credential();
    const password = credential();
    setEnv({
      TAWSEEL_BASE_URL: BASE_URL,
      TAWSEEL_API_KEY: apiKey,
      TAWSEEL_PASSWORD: password,
    });
    expect(tawseelConfig()).toEqual({
      enabled: true,
      baseUrl: BASE_URL,
      apiKey,
      password,
    });
  });

  it('takes the origin with or without a trailing slash, and drops spaces a header cannot carry', () => {
    const apiKey = credential();
    const password = credential();
    setEnv({
      TAWSEEL_BASE_URL: ` ${BASE_URL}/ `,
      TAWSEEL_API_KEY: ` ${apiKey} `,
      TAWSEEL_PASSWORD: `${password}\t`,
    });
    expect(tawseelConfig()).toEqual({
      enabled: true,
      baseUrl: BASE_URL,
      apiKey,
      password,
    });
  });

  it.each([
    ['plain http', 'http://tawseel.example.test', /must use https/],
    ['a path', `${BASE_URL}/index.php`, /must be an origin only/],
    ['a query', `${BASE_URL}/?mode=test`, /must be an origin only/],
    ['a fragment', `${BASE_URL}/#top`, /must be an origin only/],
    ['credentials', 'https://user:pw@tawseel.example.test', /origin only/],
    ['not a URL at all', 'tawseel.example.test', /is not a valid URL/],
  ])(
    'refuses to boot on a base URL with %s, without repeating it',
    (_case, url, why) => {
      setEnv({
        TAWSEEL_BASE_URL: url,
        TAWSEEL_API_KEY: credential(),
        TAWSEEL_PASSWORD: credential(),
      });
      const message = refusal();
      expect(message).toMatch(why);
      expect(message).toMatch(/^TAWSEEL_BASE_URL /);
      expect(message).not.toContain(url);
    },
  );

  it.each(['TAWSEEL_API_KEY', 'TAWSEEL_PASSWORD'])(
    'refuses to boot when %s is missing or blank, without repeating the other',
    (name) => {
      const other = credential();
      const otherName =
        name === 'TAWSEEL_API_KEY' ? 'TAWSEEL_PASSWORD' : 'TAWSEEL_API_KEY';
      for (const value of [undefined, '', '   ']) {
        setEnv({
          TAWSEEL_BASE_URL: BASE_URL,
          [otherName]: other,
          ...(value === undefined ? {} : { [name]: value }),
        });
        const message = refusal();
        expect(message).toBe(
          `${name} must be set when TAWSEEL_BASE_URL is set.`,
        );
        expect(message).not.toContain(other);
      }
    },
  );

  it.each([
    ['a line break', (value: string) => `${value}\n${value}`],
    ['a curly quote', (value: string) => `‘${value}’`],
    ['a non-ASCII letter', (value: string) => `${value}é`],
  ])(
    'refuses a credential with %s, which no header can carry, without repeating it',
    (_case, spoil) => {
      const apiKey = spoil(credential());
      const password = credential();
      setEnv({
        TAWSEEL_BASE_URL: BASE_URL,
        TAWSEEL_API_KEY: apiKey,
        TAWSEEL_PASSWORD: password,
      });
      const message = refusal();
      expect(message).toMatch(/^TAWSEEL_API_KEY must be printable ASCII/);
      expect(message).not.toContain(apiKey.trim());
      expect(message).not.toContain(password);
    },
  );
});

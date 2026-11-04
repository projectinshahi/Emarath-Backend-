import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { UserRole } from '../src/generated/prisma/client';
import { TAWSEEL_DISABLED_MESSAGE } from '../src/logistics/tawseel/tawseel.client';
import { createE2EApp, type E2EAgent } from './e2e-app';

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const PICKUP_LOCATIONS = '/api/logistics/tawseel/pickup-locations';
const BASE_URL = 'https://tawseel.example.test';
/** Fresh each run, with the characters a `.env` file mangles: nothing secret-looking lives here. */
const API_KEY = `e2e#k$${randomBytes(6).toString('hex')}`;
const PASSWORD = `e2e@p#${randomBytes(6).toString('hex')}`;

/** Get Pickup Locations' answer as the API document prints it (its first location). */
const DOCUMENTED = {
  response: true,
  results: [
    {
      pickup_id: '1',
      location_name: 'Al Qouz warehouse',
      contact_person: 'test ',
      contact_no: '0501234567',
      address_1: 'Al Qouz Mall - 17B Street - Dubai - United Arab Emirates',
      pickup_city: 'Dubai',
      awb_size: 'A5',
    },
  ],
};

const KEYS = ['TAWSEEL_BASE_URL', 'TAWSEEL_API_KEY', 'TAWSEEL_PASSWORD'];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

/** Tawseel's config is read when an app is built, so each app is built under its own settings. */
function setTawseelEnv(vars: Record<string, string>): void {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, vars);
}

/**
 * Contract test for Tawseel's pickup locations (Tawseel integration, Phase 1): who reaches the
 * route, what it returns, and how Tawseel's failures reach the caller. Tawseel itself is a fake
 * `fetch`, so no request leaves the test; the guards, the controller and the client are the app's
 * own. The route reads no database, so nothing here needs one (see e2e-app.ts).
 */
describe('Tawseel pickup locations (e2e)', () => {
  let app: INestApplication<App>;
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  const cookieFor = async (role: UserRole): Promise<string> => {
    const token = await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' });
    return `access_token=${token}`;
  };
  const server = () => request(app.getHttpServer());
  const readers: UserRole[] = [UserRole.LOGISTICS_MANAGER, UserRole.SUPERADMIN];
  const others = Object.values(UserRole).filter(
    (role) => !readers.includes(role),
  );
  /** A fresh answer per call: a Response body can be read once. */
  const answerWith = (body: unknown) =>
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify(body), { status: 200 })),
    );
  const expectNoSecrets = (text: string) => {
    for (const secret of [API_KEY, PASSWORD]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(encodeURIComponent(secret));
    }
  };

  beforeAll(async () => {
    setTawseelEnv({
      TAWSEEL_BASE_URL: BASE_URL,
      TAWSEEL_API_KEY: API_KEY,
      TAWSEEL_PASSWORD: PASSWORD,
    });
    ({ app } = await createE2EApp());
  });

  beforeEach(() => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected fetch'));
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  afterAll(async () => {
    await app.close();
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('refuses a caller without a session (401), without calling Tawseel', async () => {
    await server().get(PICKUP_LOCATIONS).expect(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(others)(
    '%s is refused (403) before Tawseel is called',
    async (role) => {
      await server()
        .get(PICKUP_LOCATIONS)
        .set('Cookie', await cookieFor(role))
        .expect(403);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(readers)(
    '%s reads the locations Tawseel lists, and the credentials stay on the server',
    async (role) => {
      answerWith(DOCUMENTED);
      const response = await server()
        .get(PICKUP_LOCATIONS)
        .set('Cookie', await cookieFor(role))
        .expect(200);

      expect(response.body).toEqual({
        rows: [
          {
            pickupId: '1',
            locationName: 'Al Qouz warehouse',
            contactPerson: 'test ',
            contactNo: '0501234567',
            address: 'Al Qouz Mall - 17B Street - Dubai - United Arab Emirates',
            pickupCity: 'Dubai',
            awbSize: 'A5',
          },
        ],
        total: 1,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/index.php/tawseel_api/get_PickupLists`);
      expect(init).toMatchObject({
        method: 'POST',
        headers: { api: API_KEY, pwd: PASSWORD },
      });
      expectNoSecrets(response.text);
      expectNoSecrets(JSON.stringify(response.headers));
    },
  );

  it("passes Tawseel's refusal on as a 502 with its message, the credentials redacted", async () => {
    answerWith({ response: false, message: `Invalid api ${API_KEY}` });
    const response = await server()
      .get(PICKUP_LOCATIONS)
      .set('Cookie', await cookieFor(UserRole.LOGISTICS_MANAGER))
      .expect(502);
    expect(response.body).toMatchObject({
      statusCode: 502,
      message: 'Tawseel refused the request: Invalid api [redacted]',
    });
    expectNoSecrets(response.text);
  });

  it('answers 504 when Tawseel does not answer in time', async () => {
    fetchMock.mockRejectedValue(
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      ),
    );
    const response = await server()
      .get(PICKUP_LOCATIONS)
      .set('Cookie', await cookieFor(UserRole.SUPERADMIN))
      .expect(504);
    expect(response.body).toMatchObject({
      statusCode: 504,
      message: 'Tawseel did not answer within 15 seconds. Try again.',
    });
  });

  it('answers 502 when Tawseel cannot be reached or sends what the document does not describe', async () => {
    const cookie = await cookieFor(UserRole.SUPERADMIN);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await server().get(PICKUP_LOCATIONS).set('Cookie', cookie).expect(502, {
      statusCode: 502,
      message: 'Tawseel could not be reached. Try again.',
      error: 'Bad Gateway',
    });
    fetchMock.mockResolvedValueOnce(
      new Response('<b>Warning</b>: Undefined index', { status: 200 }),
    );
    await server().get(PICKUP_LOCATIONS).set('Cookie', cookie).expect(502, {
      statusCode: 502,
      message: 'Tawseel sent an answer that could not be read.',
      error: 'Bad Gateway',
    });
  });

  describe('while Tawseel is not set up', () => {
    let off: INestApplication<App>;
    let manager: E2EAgent;

    beforeAll(async () => {
      // Blank, not absent, so a developer's own `.env` cannot switch it back on (process.env wins).
      setTawseelEnv({ TAWSEEL_BASE_URL: '' });
      ({ app: off, api: manager } = await createE2EApp(
        UserRole.LOGISTICS_MANAGER,
      ));
    });

    afterAll(async () => {
      await off.close();
    });

    it('answers 503 to a reader, without calling Tawseel', async () => {
      const response = await manager.get(PICKUP_LOCATIONS).expect(503);
      expect(response.body).toMatchObject({
        statusCode: 503,
        message: TAWSEEL_DISABLED_MESSAGE,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

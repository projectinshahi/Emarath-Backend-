import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { TawseelConfig } from '../../config/tawseel.config';
import {
  TAWSEEL_DISABLED_MESSAGE,
  TAWSEEL_TIMEOUT_MS,
  TawseelClient,
  tawseelRequestInit,
} from './tawseel.client';

/*
  The Tawseel client (Phase 1): how it calls Tawseel, how it reads Get Pickup Locations, how each
  failure reaches the caller, and that the credentials never show up in a log line or an error.
  The first half fakes fetch; the second runs the real fetch against loopback stand-ins, so nothing
  here ever leaves this machine.
*/

/** Fresh each run, with the characters a `.env` file mangles: nothing secret-looking lives here. */
const API_KEY = `k#$@${randomBytes(6).toString('hex')}`;
const PASSWORD = `p@#$${randomBytes(6).toString('hex')}`;
const SECRETS = [
  API_KEY,
  PASSWORD,
  encodeURIComponent(API_KEY),
  encodeURIComponent(PASSWORD),
];
const BASE_URL = 'https://tawseel.example.test';
const ENABLED: TawseelConfig = {
  enabled: true,
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  password: PASSWORD,
};

const clientFor = (config: TawseelConfig) =>
  new TawseelClient({ getOrThrow: () => config } as unknown as ConfigService);

/** Get Pickup Locations' answer as the API document prints it (its first two locations). */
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
    {
      pickup_id: '2',
      location_name: 'Deira Warehouse',
      contact_person: 'xyz',
      contact_no: '0502345674',
      address_1:
        'Deira City Centre - 8th Street - Dubai - United Arab Emirates',
      pickup_city: 'Dubai',
      awb_size: 'A5',
    },
  ],
};
const DOCUMENTED_ROWS = [
  {
    pickupId: '1',
    locationName: 'Al Qouz warehouse',
    contactPerson: 'test ',
    contactNo: '0501234567',
    address: 'Al Qouz Mall - 17B Street - Dubai - United Arab Emirates',
    pickupCity: 'Dubai',
    awbSize: 'A5',
  },
  {
    pickupId: '2',
    locationName: 'Deira Warehouse',
    contactPerson: 'xyz',
    contactNo: '0502345674',
    address: 'Deira City Centre - 8th Street - Dubai - United Arab Emirates',
    pickupCity: 'Dubai',
    awbSize: 'A5',
  },
];

let logs: string[];

beforeEach(() => {
  logs = [];
  const capture = (message: unknown) => {
    logs.push(String(message));
  };
  jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** Neither credential, as sent or URL-encoded, in any of `texts` or in anything logged. */
function expectNoSecrets(...texts: string[]): void {
  for (const text of [...texts, ...logs]) {
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  }
}

/** The HTTP error a call fails with; fails the test if it succeeds or throws anything else. */
async function failure(call: Promise<unknown>): Promise<HttpException> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('tawseelRequestInit', () => {
  const credentials = { apiKey: API_KEY, password: PASSWORD };
  const contentType = (init: RequestInit) =>
    new Request(`${BASE_URL}/x`, init).headers.get('content-type');

  it('posts the credentials as the api and pwd headers, and returns a redirect instead of following it', () => {
    const init = tawseelRequestInit(credentials);
    expect(init).toEqual({
      method: 'POST',
      redirect: 'manual',
      headers: { api: API_KEY, pwd: PASSWORD },
    });
    expect(contentType(init)).toBeNull();
  });

  it('sends a form body as multipart form-data, as most of the document examples do', () => {
    const init = tawseelRequestInit(credentials, {
      form: { pickup_id: '1', mobile_no: '0501234567' },
    });
    expect(init.headers).toEqual({ api: API_KEY, pwd: PASSWORD });
    expect([...(init.body as FormData).entries()]).toEqual([
      ['pickup_id', '1'],
      ['mobile_no', '0501234567'],
    ]);
    expect(contentType(init)).toMatch(/^multipart\/form-data; boundary=/);
  });

  it('sends a JSON body as application/json, as the pickup request example does', () => {
    const json = {
      pickup_date: '26-Feb-2025',
      pickup_id: 1,
      pickup_time: '1PM-5PM',
      order_id: ['2502199999002', '2502199999003'],
    };
    const init = tawseelRequestInit(credentials, { json });
    expect(init.headers).toEqual({
      api: API_KEY,
      pwd: PASSWORD,
      'Content-Type': 'application/json',
    });
    expect(init.body).toBe(JSON.stringify(json));
    expect(contentType(init)).toBe('application/json');
  });
});

describe('TawseelClient over a fake fetch', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  const answer = (body: unknown, status = 200) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
    });

  beforeEach(() => {
    // An unplanned call fails loudly here instead of reaching for the network.
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected fetch'));
  });

  it('refuses with a 503 and calls nothing while Tawseel is not set up', async () => {
    const error = await failure(
      clientFor({ enabled: false }).getPickupLocations(),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.message).toBe(TAWSEEL_DISABLED_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts Get Pickup Locations once, with the credentials in headers and a 15 s deadline', async () => {
    fetchMock.mockResolvedValue(answer(DOCUMENTED));
    const deadline = jest.spyOn(AbortSignal, 'timeout');

    await expect(clientFor(ENABLED).getPickupLocations()).resolves.toEqual(
      DOCUMENTED_ROWS,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/index.php/tawseel_api/get_PickupLists`);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { api: API_KEY, pwd: PASSWORD },
    });
    expect(init?.body).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(deadline).toHaveBeenCalledWith(TAWSEEL_TIMEOUT_MS);
    expect(logs).toEqual([
      expect.stringMatching(/^Tawseel get_PickupLists: ok after \d+ ms$/),
    ]);
  });

  it('reads numeric ids as text, a missing detail as null, and an empty list as none', async () => {
    fetchMock.mockResolvedValueOnce(
      answer({ response: true, results: [{ pickup_id: 7 }] }),
    );
    await expect(clientFor(ENABLED).getPickupLocations()).resolves.toEqual([
      {
        pickupId: '7',
        locationName: null,
        contactPerson: null,
        contactNo: null,
        address: null,
        pickupCity: null,
        awbSize: null,
      },
    ]);
    fetchMock.mockResolvedValueOnce(answer({ response: true, results: [] }));
    await expect(clientFor(ENABLED).getPickupLocations()).resolves.toEqual([]);
  });

  it("turns Tawseel's HTTP 200 refusal into a 502 carrying its own message", async () => {
    fetchMock.mockResolvedValue(
      answer({ response: false, message: 'No Data Available' }),
    );
    const error = await failure(clientFor(ENABLED).getPickupLocations());
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe(
      'Tawseel refused the request: No Data Available',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([
      expect.stringMatching(
        /^Tawseel get_PickupLists: refused after \d+ ms: No Data Available$/,
      ),
    ]);
  });

  it('refuses plainly when the refusal has no message, and caps a long one', async () => {
    fetchMock.mockResolvedValueOnce(
      answer({ response: false, awb_number: -1 }),
    );
    expect(
      (await failure(clientFor(ENABLED).getPickupLocations())).message,
    ).toBe('Tawseel refused the request.');

    fetchMock.mockResolvedValueOnce(
      answer({ response: false, message: 'x'.repeat(1000) }),
    );
    expect(
      (await failure(clientFor(ENABLED).getPickupLocations())).message,
    ).toBe(`Tawseel refused the request: ${'x'.repeat(300)}…`);
  });

  it('redacts the credentials from a refusal that repeats them, in the error and in the log', async () => {
    fetchMock.mockResolvedValue(
      answer({
        response: false,
        message: `Wrong pwd ${PASSWORD} for api ${encodeURIComponent(API_KEY)}`,
      }),
    );
    const error = await failure(clientFor(ENABLED).getPickupLocations());
    expect(error.message).toBe(
      'Tawseel refused the request: Wrong pwd [redacted] for api [redacted]',
    );
    expectNoSecrets(error.message, JSON.stringify(error.getResponse()));
  });

  it('answers a non-2xx status with a 502 naming it, logging a redacted excerpt', async () => {
    fetchMock.mockResolvedValue(
      answer(`<html><body>Server error for ${API_KEY}</body></html>`, 500),
    );
    const error = await failure(clientFor(ENABLED).getPickupLocations());
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe('Tawseel answered with HTTP 500.');
    expect(logs).toEqual([
      expect.stringMatching(
        /^Tawseel get_PickupLists: HTTP 500 after \d+ ms: <html><body>Server error for \[redacted\]<\/body><\/html>$/,
      ),
    ]);
    expectNoSecrets(error.message);
  });

  it.each([
    ['an HTML warning page', '<br />\n<b>Warning</b>: Undefined index'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a JSON string', '"ok"'],
    ['"response" as text', '{"response":"true","results":[]}'],
    ['no "response" at all', '{"results":[]}'],
    ['no results list', '{"response":true}'],
    ['results that are not a list', '{"response":true,"results":{}}'],
    [
      'an entry without a pickup id',
      '{"response":true,"results":[{"location_name":"X"}]}',
    ],
    ['a blank pickup id', '{"response":true,"results":[{"pickup_id":"  "}]}'],
    ['an entry that is not an object', '{"response":true,"results":[null]}'],
  ])(
    'answers %s with a 502 that names nothing it received',
    async (_case, body) => {
      fetchMock.mockResolvedValue(answer(body));
      const error = await failure(clientFor(ENABLED).getPickupLocations());
      expect(error).toBeInstanceOf(BadGatewayException);
      expect(error.message).toBe(
        'Tawseel sent an answer that could not be read.',
      );
      expect(logs).toEqual([
        expect.stringMatching(/^Tawseel get_PickupLists: unreadable answer, /),
      ]);
    },
  );

  it('answers a connection failure with a 502, logging its code and never its message', async () => {
    fetchMock.mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${API_KEY}`), {
          code: 'ENOTFOUND',
        }),
      }),
    );
    const error = await failure(clientFor(ENABLED).getPickupLocations());
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe('Tawseel could not be reached. Try again.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([
      expect.stringMatching(
        /^Tawseel get_PickupLists: could not connect \(ENOTFOUND\) after \d+ ms$/,
      ),
    ]);
    expectNoSecrets(error.message);
  });

  it("never logs fetch's own message, which repeats a header value it refuses", async () => {
    fetchMock.mockRejectedValue(
      new TypeError(
        `Headers.append: "${PASSWORD}" is an invalid header value.`,
      ),
    );
    const error = await failure(clientFor(ENABLED).getPickupLocations());
    expect(error.message).toBe('Tawseel could not be reached. Try again.');
    expect(logs).toEqual([
      expect.stringMatching(/could not connect \(TypeError\)/),
    ]);
    expectNoSecrets(error.message);
  });
});

describe('TawseelClient over the wire, against loopback stand-ins', () => {
  type Seen = {
    method?: string;
    url?: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  };
  let seen: Seen[];
  let respond: (res: http.ServerResponse) => void;
  let reachedElsewhere: number;
  let tawseel: http.Server;
  let elsewhere: http.Server;
  let baseUrl: string;
  let elsewhereUrl: string;

  const listen = (server: http.Server) =>
    new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      );
    });
  const wireClient = () =>
    clientFor({ enabled: true, baseUrl, apiKey: API_KEY, password: PASSWORD });
  /**
   * Stands in for the 15 s deadline with one that expires after 100 ms, aborting with the same
   * TimeoutError AbortSignal.timeout does, so a test can watch it expire. The client still asks
   * for 15 s.
   */
  const shortDeadline = () =>
    jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new DOMException(
              'The operation was aborted due to timeout',
              'TimeoutError',
            ),
          ),
        100,
      );
      return controller.signal;
    });

  beforeAll(async () => {
    tawseel = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        });
        respond(res);
      });
    });
    elsewhere = http.createServer((_req, res) => {
      reachedElsewhere += 1;
      res.end('{}');
    });
    [baseUrl, elsewhereUrl] = await Promise.all([
      listen(tawseel),
      listen(elsewhere),
    ]);
  });

  afterAll(async () => {
    for (const server of [tawseel, elsewhere]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    seen = [];
    reachedElsewhere = 0;
    respond = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(DOCUMENTED));
    };
  });

  it('sends a bodiless POST to the documented path, the credentials intact in their headers', async () => {
    await expect(wireClient().getPickupLocations()).resolves.toEqual(
      DOCUMENTED_ROWS,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/index.php/tawseel_api/get_PickupLists',
      body: '',
    });
    expect(seen[0].headers).toMatchObject({ api: API_KEY, pwd: PASSWORD });
    expect(seen[0].headers['content-type']).toBeUndefined();
  });

  it('carries a form body as multipart and a JSON body as JSON', async () => {
    respond = (res) => res.end('{}');
    const credentials = { apiKey: API_KEY, password: PASSWORD };
    await fetch(
      `${baseUrl}/form`,
      tawseelRequestInit(credentials, {
        form: { awb_number: '2604219999001' },
      }),
    );
    await fetch(
      `${baseUrl}/json`,
      tawseelRequestInit(credentials, { json: { pickup_id: 1 } }),
    );
    expect(seen[0].headers['content-type']).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    expect(seen[0].body).toContain('name="awb_number"');
    expect(seen[0].body).toContain('2604219999001');
    expect(seen[1].headers['content-type']).toBe('application/json');
    expect(seen[1].body).toBe('{"pickup_id":1}');
  });

  it('never follows a redirect, so the credentials go nowhere else', async () => {
    respond = (res) => {
      res.writeHead(302, { Location: `${elsewhereUrl}/collect` });
      res.end();
    };
    const error = await failure(wireClient().getPickupLocations());
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe('Tawseel answered with HTTP 302.');
    expect(reachedElsewhere).toBe(0);
  });

  it('gives up with a 504 when Tawseel does not answer before the deadline', async () => {
    const deadline = shortDeadline();
    respond = () => undefined;
    const error = await failure(wireClient().getPickupLocations());
    expect(error).toBeInstanceOf(GatewayTimeoutException);
    expect(error.message).toBe(
      'Tawseel did not answer within 15 seconds. Try again.',
    );
    expect(deadline).toHaveBeenCalledWith(TAWSEEL_TIMEOUT_MS);
    expect(logs).toEqual(['Tawseel get_PickupLists: no answer within 15 s']);
  });

  it('gives up with a 504 when the answer starts but never finishes', async () => {
    shortDeadline();
    respond = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"response":');
    };
    const error = await failure(wireClient().getPickupLocations());
    expect(error).toBeInstanceOf(GatewayTimeoutException);
    expectNoSecrets(error.message);
  });
});

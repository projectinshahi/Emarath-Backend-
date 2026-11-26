import { randomBytes } from 'node:crypto';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DoubleTickConfig } from '../config/doubletick.config';
import {
  DoubleTickClient,
  DoubleTickRefusedException,
  maskDigits,
  readSendAnswer,
} from './doubletick.client';

/*
  The DoubleTick client (S1/S2): the documented calls it makes, how each answer is read, and that
  the key never shows up in a log line or an error. fetch is faked throughout, so nothing here
  leaves this machine.
*/

const API_KEY = `key_${randomBytes(12).toString('hex')}`;
const MESSAGE_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ENABLED: DoubleTickConfig = {
  enabled: true,
  apiKey: API_KEY,
  wabaNumber: '971564969003',
};
const clientFor = (config: DoubleTickConfig) =>
  new DoubleTickClient({
    getOrThrow: () => config,
  } as unknown as ConfigService);

const answer = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
  });

const SEND = {
  to: '+971500000001',
  messageId: MESSAGE_ID,
  templateName: 'hello_v2',
  language: 'en',
};

describe('readSendAnswer', () => {
  it.each([
    [
      'the reference: one entry per message',
      [{ status: 'ENQUEUED', messageId: MESSAGE_ID }],
    ],
    [
      'a messages envelope',
      { messages: [{ status: 'ENQUEUED', messageId: MESSAGE_ID }] },
    ],
    ['lower-case status', [{ status: 'enqueued', messageId: MESSAGE_ID }]],
  ])('accepts ENQUEUED in %s', (_, body) => {
    expect(readSendAnswer(JSON.stringify(body))).toEqual({
      kind: 'accepted',
      status: 'ENQUEUED',
      messageId: MESSAGE_ID,
    });
  });

  it("accepts the guide's single SENT object", () => {
    expect(
      readSendAnswer(
        JSON.stringify({
          status: 'SENT',
          recipient: '+971500000001',
          messageId: 'dt-1',
        }),
      ),
    ).toEqual({ kind: 'accepted', status: 'SENT', messageId: 'dt-1' });
  });

  it('accepts without an id when DoubleTick names none', () => {
    expect(readSendAnswer('[{"status":"ENQUEUED"}]')).toEqual({
      kind: 'accepted',
      status: 'ENQUEUED',
      messageId: null,
    });
  });

  it("reads a FAILED entry as failed, with DoubleTick's reason", () => {
    expect(
      readSendAnswer(
        JSON.stringify([
          {
            status: 'FAILED',
            errorMessage: 'Template not found for language en',
          },
        ]),
      ),
    ).toEqual({
      kind: 'failed',
      reason:
        'DoubleTick did not accept the message: Template not found for language en',
    });
    expect(readSendAnswer('[{"status":"FAILED"}]')).toEqual({
      kind: 'failed',
      reason: 'DoubleTick did not accept the message.',
    });
  });

  it.each([
    ['not JSON', 'Created'],
    ['an empty body', ''],
    ['no status', '[{"messageId":"x"}]'],
    ['an unknown status', '[{"status":"QUEUED_SOMEWHERE"}]'],
    [
      'two entries for one message',
      '[{"status":"ENQUEUED"},{"status":"ENQUEUED"}]',
    ],
    ['no entry', '[]'],
    ['a bare string', '"ok"'],
  ])('never guesses success from %s', (_, text) => {
    expect(readSendAnswer(text).kind).toBe('unknown');
  });
});

describe('maskDigits', () => {
  it('keeps the last four digits of phone-like runs only', () => {
    expect(maskDigits('invalid number +971500000001 (code 131026)')).toBe(
      'invalid number …0001 (code 131026)',
    );
    expect(maskDigits('id 2026-11-19, no phone')).toBe(
      'id 2026-11-19, no phone',
    );
  });
});

describe('DoubleTickClient', () => {
  let fetchMock: jest.SpyInstance;
  let logged: string[];

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((message: unknown) => {
          logged.push(String(message));
        });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const expectNoKeyIn = (...texts: string[]) => {
    for (const text of [...texts, ...logged]) {
      expect(text).not.toContain(API_KEY);
    }
  };

  it('refuses every call with a 503 while DoubleTick is off, calling nothing', async () => {
    const client = clientFor({ enabled: false });
    expect(client.enabled).toBe(false);
    await expect(client.listTemplates()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(client.sendTemplate(SEND)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the configured channel from List Channel Details, with the key as sent and no redirect', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        channels: [
          {
            channelId: 'intg_1',
            wabaNumber: '971564969003',
            displayName: 'Emirath.com',
            status: 'CONNECTED',
          },
        ],
      }),
    );
    await expect(clientFor(ENABLED).getChannel()).resolves.toEqual({
      channelId: 'intg_1',
      wabaNumber: '971564969003',
      displayName: 'Emirath.com',
      status: 'CONNECTED',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://public.doubletick.io/organization/channel/profile?wabaNumber=971564969003',
    );
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      API_KEY,
    );
  });

  it('answers null when the configured number is not among the channels', async () => {
    fetchMock.mockResolvedValue(answer(200, { channels: [] }));
    await expect(clientFor(ENABLED).getChannel()).resolves.toBeNull();
  });

  it('lists the templates of the configured number only', async () => {
    fetchMock.mockResolvedValue(
      answer(200, [
        { name: 'a', language: 'en', status: 'APPROVED', components: [] },
        { nonsense: true },
      ]),
    );
    const templates = await clientFor(ENABLED).listTemplates();
    expect(templates.map((t) => t.name)).toEqual(['a']);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      'https://public.doubletick.io/v2/templates?wabaPhoneNumbers=971564969003',
    );
  });

  it('sends one template from the configured number, written with its "+", under our messageId', async () => {
    fetchMock.mockResolvedValue(
      answer(201, [{ status: 'ENQUEUED', messageId: MESSAGE_ID }]),
    );
    await expect(
      clientFor(ENABLED).sendTemplate({
        ...SEND,
        header: { type: 'IMAGE', mediaUrl: 'https://cdn.example.test/a.png' },
      }),
    ).resolves.toEqual({
      kind: 'accepted',
      status: 'ENQUEUED',
      messageId: MESSAGE_ID,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://public.doubletick.io/whatsapp/message/template');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(JSON.parse(init.body as string)).toEqual({
      messages: [
        {
          from: '+971564969003',
          to: '+971500000001',
          messageId: MESSAGE_ID,
          content: {
            templateName: 'hello_v2',
            language: 'en',
            templateData: {
              header: {
                type: 'IMAGE',
                mediaUrl: 'https://cdn.example.test/a.png',
              },
              body: { placeholders: [] },
            },
          },
        },
      ],
    });
    expect(logged.join('\n')).toContain('ENQUEUED (our id echoed)');
  });

  it('reports a FAILED entry inside a 2xx as failed, never as accepted', async () => {
    fetchMock.mockResolvedValue(
      answer(201, [{ status: 'FAILED', errorMessage: 'Template not found' }]),
    );
    await expect(clientFor(ENABLED).sendTemplate(SEND)).resolves.toEqual({
      kind: 'failed',
      reason: 'DoubleTick did not accept the message: Template not found',
    });
  });

  it('reports an unreadable 2xx as unknown: it may have gone out', async () => {
    fetchMock.mockResolvedValue(answer(201, ''));
    await expect(clientFor(ENABLED).sendTemplate(SEND)).resolves.toMatchObject({
      kind: 'unknown',
    });
  });

  it.each([400, 401, 403, 404, 422, 429, 302])(
    'reports HTTP %i on a send as failed: refused, nothing sent',
    async (status) => {
      fetchMock.mockResolvedValue(
        answer(status, { statusCode: status, message: `bad ${API_KEY}` }),
      );
      const outcome = await clientFor(ENABLED).sendTemplate(SEND);
      expect(outcome.kind).toBe('failed');
      expectNoKeyIn(JSON.stringify(outcome));
    },
  );

  it.each([500, 502, 503, 504, 408])(
    'reports HTTP %i on a send as unknown: DoubleTick may have taken it',
    async (status) => {
      fetchMock.mockResolvedValue(answer(status, 'upstream trouble'));
      await expect(clientFor(ENABLED).sendTemplate(SEND)).resolves.toEqual({
        kind: 'unknown',
        why: `HTTP ${status}`,
      });
    },
  );

  it('reports a timeout or a failed connection on a send as unknown', async () => {
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('t'), { name: 'TimeoutError' }),
    );
    await expect(clientFor(ENABLED).sendTemplate(SEND)).resolves.toMatchObject({
      kind: 'unknown',
    });
    fetchMock.mockRejectedValueOnce(
      Object.assign(new TypeError(`fetch failed ${API_KEY}`), {
        cause: { code: 'ECONNREFUSED' },
      }),
    );
    await expect(clientFor(ENABLED).sendTemplate(SEND)).resolves.toMatchObject({
      kind: 'unknown',
    });
    expectNoKeyIn();
  });

  it("shows DoubleTick's reason to the caller but masks the customer's number in the log", async () => {
    fetchMock.mockResolvedValue(
      answer(400, {
        statusCode: 400,
        message: 'invalid recipient 971500000001',
      }),
    );
    const outcome = await clientFor(ENABLED).sendTemplate(SEND);
    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'DoubleTick refused the request: invalid recipient 971500000001',
    });
    const log = logged.join('\n');
    expect(log).toContain('invalid recipient …0001');
    expect(log).not.toContain('971500000001');
  });

  it.each([
    [401, 'DoubleTick refused the API key.'],
    [403, 'The DoubleTick API key lacks permission for this action.'],
    [429, 'DoubleTick is rate-limiting requests. Try again in a moment.'],
  ])(
    'maps HTTP %i on a read to a refusal without echoing the key',
    async (status, message) => {
      fetchMock.mockResolvedValue(
        answer(status, { statusCode: status, message: `bad ${API_KEY}` }),
      );
      const error = await clientFor(ENABLED)
        .listTemplates()
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DoubleTickRefusedException);
      expect((error as Error).message).toBe(message);
      expectNoKeyIn((error as Error).message);
    },
  );

  it('reads Get Message Status, and a 404 as "not found"', async () => {
    fetchMock.mockResolvedValueOnce(
      answer(200, {
        sentAt: '2026-11-19T10:00:00.000Z',
        deliveredAt: null,
        readAt: null,
        failedAt: null,
      }),
    );
    const client = clientFor(ENABLED);
    await expect(client.getMessageStatus('m-1')).resolves.toEqual({
      sentAt: '2026-11-19T10:00:00.000Z',
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      failedReason: null,
    });
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      'https://public.doubletick.io/whatsapp/message/status?messageId=m-1',
    );
    fetchMock.mockResolvedValueOnce(answer(404, { statusCode: 404 }));
    await expect(client.getMessageStatus('m-2')).resolves.toBeNull();
  });
});

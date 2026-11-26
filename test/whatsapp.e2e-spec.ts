import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { Prisma, UserRole } from '../src/generated/prisma/client';
import { NOT_FOUND_GRACE_MS } from '../src/whatsapp/whatsapp.service';
import { createE2EApp } from './e2e-app';

/*
  Contract test for WhatsApp through DoubleTick (S1/S2), over HTTP: who reaches each of the four
  routes, what the validation pipe refuses, and how DoubleTick's answers reach the caller and the
  database. The guards, pipe, controller, service and DoubleTick client are the app's own;
  DoubleTick is a fake `fetch`, and the database an in-memory stand-in (the Prisma driver adapter
  does not run under the Jest VM). No request leaves the test and no key is real.
*/

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_LEAD = '33333333-3333-4333-8333-333333333333';
const API_KEY = `key_e2e${randomBytes(12).toString('hex')}`;
const WABA = '971500000000';
const LEAD_PHONE = '971500000001';
const DT = 'https://public.doubletick.io';

const CHANNEL = '/api/whatsapp/channel';
const TEMPLATES = '/api/whatsapp/templates';
const SEND = (lead = LEAD_ID) => `/api/leads/${lead}/whatsapp`;
const LOG = (lead = LEAD_ID) => `/api/leads/${lead}/whatsapp-messages`;

const TEMPLATE_LIST = [
  {
    id: 1,
    name: 'test_2',
    language: 'en',
    category: 'MARKETING',
    status: 'APPROVED',
    wabaPhoneNumber: WABA,
    components: [{ type: 'BODY', text: 'sample test' }],
  },
  {
    id: 2,
    name: 'ambre_order_now_flow',
    language: 'en',
    category: 'MARKETING',
    status: 'APPROVED',
    wabaPhoneNumber: WABA,
    components: [
      {
        type: 'HEADER',
        format: 'IMAGE',
        variables: [{ mediaUrl: 'https://media.example.test/ambre.jpeg' }],
      },
      { type: 'BODY', text: 'Offer' },
    ],
  },
  {
    id: 3,
    name: 'order_assist',
    language: 'en',
    category: 'MARKETING',
    status: 'APPROVED',
    wabaPhoneNumber: WABA,
    components: [
      { type: 'BODY', text: 'Hi {{name}}', variables: [{ name: 'name' }] },
    ],
  },
];

interface Row {
  id: string;
  leadId: string;
  providerMessageId: string;
  dtMessageId: string | null;
  createdAt: Date;
  status: string;
  statusAt: Date | null;
  failureReason: string | null;
  sentById: string | null;
  templateName: string;
  templateLanguage: string;
  content: string | null;
  fromNumber: string;
  toNumber: string;
  sentBy: { name: string };
}

/** The rows these routes touch: one lead, its WhatsApp messages and the audit events. */
function memoryDatabase() {
  const rows: Row[] = [];
  const leadRow = {
    id: LEAD_ID,
    pipeline: 'Lead Pipeline',
    primaryPhone: LEAD_PHONE,
    secondaryPhone: null,
    whatsappAttempts: 0,
  };
  const audits: { action: string }[] = [];
  const copy = (row?: Row) => (row ? { ...row } : null);
  const prisma = {
    $queryRaw: () => Promise.resolve([]),
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    // No pipeline is closed to the caller (CurrentUserService reads this on every request).
    pipeline: { findMany: () => Promise.resolve([]) },
    lead: {
      findFirst: ({ where }: { where: { AND: { id?: string }[] } }) =>
        Promise.resolve(where.AND[1].id === leadRow.id ? { ...leadRow } : null),
      update: () => {
        leadRow.whatsappAttempts += 1;
        return Promise.resolve({});
      },
    },
    whatsappMessage: {
      findUnique: ({ where }: { where: { providerMessageId: string } }) =>
        Promise.resolve(
          copy(
            rows.find((r) => r.providerMessageId === where.providerMessageId),
          ),
        ),
      findFirst: ({ where }: { where: { leadId: string; status: string } }) =>
        Promise.resolve(
          copy(
            [...rows]
              .reverse()
              .find(
                (r) => r.leadId === where.leadId && r.status === where.status,
              ),
          ),
        ),
      findMany: ({ where }: { where: { leadId: string } }) =>
        Promise.resolve(
          [...rows]
            .reverse()
            .filter((r) => r.leadId === where.leadId)
            .map((r) => copy(r)),
        ),
      findUniqueOrThrow: ({ where }: { where: { id: string } }) =>
        Promise.resolve(copy(rows.find((r) => r.id === where.id))),
      create: ({ data }: { data: Partial<Row> }) => {
        if (rows.some((r) => r.providerMessageId === data.providerMessageId)) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Unique constraint', {
              code: 'P2002',
              clientVersion: 'e2e',
            }),
          );
        }
        const row = {
          id: randomUUID(),
          dtMessageId: null,
          createdAt: new Date(),
          statusAt: null,
          failureReason: null,
          sentBy: { name: 'E2E Agent' },
          ...data,
        } as Row;
        rows.push(row);
        return Promise.resolve(copy(row));
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<Row>;
      }) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return Promise.resolve(copy(row));
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string; status: string };
        data: Partial<Row>;
      }) => {
        const row = rows.find(
          (r) => r.id === where.id && r.status === where.status,
        );
        if (row) Object.assign(row, data);
        return Promise.resolve({ count: row ? 1 : 0 });
      },
    },
    auditEvent: {
      createMany: ({ data }: { data: { action: string }[] }) => {
        audits.push(...data);
        return Promise.resolve({ count: data.length });
      },
    },
  };
  return { prisma, rows, audits, leadRow };
}

/** A Whatsapp Log row as the routes answer with it. */
type Item = {
  providerMessageId: string;
  status: string;
  failureReason: string | null;
};

/** One fake DoubleTick answer, by path; `send` and `status` vary per test. */
interface FakeDoubleTick {
  send: () => Promise<Response>;
  status: (messageId: string) => Promise<Response>;
  templates: () => Promise<Response>;
}
const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

const KEYS = ['DOUBLETICK_API_KEY', 'DOUBLETICK_WABA_NUMBER'];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

describe('WhatsApp through DoubleTick (e2e)', () => {
  let on: INestApplication<App>;
  let off: INestApplication<App>;
  let db: ReturnType<typeof memoryDatabase>;
  let fake: FakeDoubleTick;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  const sends: { body: Record<string, unknown>; auth: string }[] = [];

  const cookieFor = async (app: INestApplication<App>, role: UserRole) =>
    `access_token=${await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' })}`;
  const as = async (app: INestApplication<App>, role: UserRole) => {
    const cookie = await cookieFor(app, role);
    const server = () => request(app.getHttpServer());
    return {
      get: (url: string) => server().get(url).set('Cookie', cookie),
      post: (url: string, body: object) =>
        server().post(url).set('Cookie', cookie).send(body),
    };
  };
  const body = (messageId: string, over: Record<string, unknown> = {}) => ({
    messageId,
    templateName: 'test_2',
    language: 'en',
    to: LEAD_PHONE,
    ...over,
  });
  const templateSends = () => sends.length;
  const expectNoKey = (text: string) => expect(text).not.toContain(API_KEY);

  beforeAll(async () => {
    for (const key of KEYS) delete process.env[key];
    ({ app: off } = await createE2EApp(
      undefined,
      undefined,
      memoryDatabase().prisma,
    ));
    process.env.DOUBLETICK_API_KEY = API_KEY;
    process.env.DOUBLETICK_WABA_NUMBER = `+${WABA}`;
    db = memoryDatabase();
    ({ app: on } = await createE2EApp(undefined, undefined, db.prisma));
  });

  beforeEach(() => {
    db.rows.length = 0;
    db.audits.length = 0;
    db.leadRow.whatsappAttempts = 0;
    sends.length = 0;
    fake = {
      send: () =>
        json(201, [
          { status: 'ENQUEUED', messageId: sends.at(-1)!.body.messageId },
        ]),
      status: () => json(404, { statusCode: 404, message: 'Not found' }),
      templates: () => json(200, TEMPLATE_LIST),
    };
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const auth = String(
          (init?.headers as Record<string, string>)?.Authorization,
        );
        if (url === `${DT}/organization/channel/profile?wabaNumber=${WABA}`) {
          return json(200, {
            channels: [
              {
                channelId: 'intg_e2e',
                wabaNumber: WABA,
                displayName: 'E2E',
                status: 'CONNECTED',
              },
            ],
          });
        }
        if (url === `${DT}/v2/templates?wabaPhoneNumbers=${WABA}`)
          return fake.templates();
        if (
          url === `${DT}/whatsapp/message/template` &&
          init?.method === 'POST'
        ) {
          const sent = JSON.parse(init.body as string) as {
            messages: Record<string, unknown>[];
          };
          sends.push({ body: sent.messages[0], auth });
          return fake.send();
        }
        if (url.startsWith(`${DT}/whatsapp/message/status?messageId=`)) {
          return fake.status(decodeURIComponent(url.split('=')[1]));
        }
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      });
  });

  afterEach(() => fetchMock.mockRestore());

  afterAll(async () => {
    await on.close();
    await off.close();
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('who reaches each route', () => {
    const roles = Object.values(UserRole);

    it.each([CHANNEL, TEMPLATES, LOG()])(
      'GET %s without a session is 401',
      async (url) => {
        await request(on.getHttpServer()).get(url).expect(401);
      },
    );

    it('POST send without a session is 401', async () => {
      await request(on.getHttpServer())
        .post(SEND())
        .send(body(randomUUID()))
        .expect(401);
      expect(templateSends()).toBe(0);
    });

    it.each(roles)('%s: channel is the administrator alone', async (role) => {
      const res = await (await as(on, role)).get(CHANNEL);
      expect(res.status).toBe(role === UserRole.SUPERADMIN ? 200 : 403);
    });

    it.each(roles)(
      '%s: templates and send are the Sales Agent alone (client 3.4)',
      async (role) => {
        const api = await as(on, role);
        const templates = await api.get(TEMPLATES);
        const sent = await api.post(SEND(UNKNOWN_LEAD), body(randomUUID()));
        if (role === UserRole.SALES_AGENT) {
          expect(templates.status).toBe(200);
          expect(sent.status).toBe(404); // admitted; the lead is outside the caller's scope
        } else {
          expect(templates.status).toBe(403);
          expect(sent.status).toBe(403);
        }
        expect(templateSends()).toBe(0);
      },
    );

    it.each(roles)(
      '%s: the Whatsapp Log follows the lead routes',
      async (role) => {
        const res = await (await as(on, role)).get(LOG(UNKNOWN_LEAD));
        const sales = [
          UserRole.SUPERADMIN,
          UserRole.SALES_MANAGER,
          UserRole.SALES_AGENT,
          UserRole.CUSTOMER_SERVICE_AGENT,
          UserRole.MARKETING_ANALYST,
        ] as UserRole[];
        expect(res.status).toBe(sales.includes(role) ? 404 : 403);
      },
    );
  });

  describe('validation', () => {
    it.each([
      ['a messageId that is not a UUID', { messageId: 'abc' }],
      ['a v1 UUID', { messageId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' }],
      ['no template', { templateName: undefined }],
      ['a language that is not a code', { language: 'English' }],
      ['a recipient that is not a number', { to: 'call me' }],
      ['an unknown field', { from: '+971500000002' }],
    ])('refuses %s with a 400, before DoubleTick is asked', async (_, over) => {
      const api = await as(on, UserRole.SALES_AGENT);
      await api.post(SEND(), body(randomUUID(), over)).expect(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a number that is not the lead's own with a 400, nothing written", async () => {
      const api = await as(on, UserRole.SALES_AGENT);
      await api
        .post(SEND(), body(randomUUID(), { to: '971599999999' }))
        .expect(400);
      expect(db.rows).toHaveLength(0);
      expect(templateSends()).toBe(0);
    });

    it('refuses a template that needs values, and one that is not approved', async () => {
      const api = await as(on, UserRole.SALES_AGENT);
      await api
        .post(SEND(), body(randomUUID(), { templateName: 'order_assist' }))
        .expect(400);
      await api
        .post(SEND(), body(randomUUID(), { templateName: 'nope' }))
        .expect(400);
      expect(templateSends()).toBe(0);
    });
  });

  describe('DoubleTick switched off', () => {
    it('offers the agent no templates (the composer keeps wa.me) and calls nothing', async () => {
      const res = await (
        await as(off, UserRole.SALES_AGENT)
      )
        .get(TEMPLATES)
        .expect(200);
      expect(res.body).toEqual({ enabled: false, templates: [] });
      const channel = await (
        await as(off, UserRole.SUPERADMIN)
      )
        .get(CHANNEL)
        .expect(200);
      expect(channel.body).toEqual({
        enabled: false,
        wabaNumber: null,
        channel: null,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers a send with 503', async () => {
      await (
        await as(off, UserRole.SALES_AGENT)
      )
        .post(SEND(), body(randomUUID()))
        .expect(503);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('reads', () => {
    it('channel: the configured number as DoubleTick reports it, the key never echoed', async () => {
      const res = await (
        await as(on, UserRole.SUPERADMIN)
      )
        .get(CHANNEL)
        .expect(200);
      expect(res.body).toEqual({
        enabled: true,
        wabaNumber: WABA,
        channel: {
          channelId: 'intg_e2e',
          wabaNumber: WABA,
          displayName: 'E2E',
          status: 'CONNECTED',
        },
      });
      expectNoKey(res.text);
    });

    it('templates: approved ones with sendability, and no media link or key in the answer', async () => {
      const res = await (
        await as(on, UserRole.SALES_AGENT)
      )
        .get(TEMPLATES)
        .expect(200);
      expect((res.body as { enabled: boolean }).enabled).toBe(true);
      expect(
        (
          res.body as { templates: { name: string; sendable: boolean }[] }
        ).templates.map((t) => [t.name, t.sendable]),
      ).toEqual([
        ['ambre_order_now_flow', true],
        ['order_assist', false],
        ['test_2', true],
      ]);
      expect(res.text).not.toContain('media.example.test');
      expectNoKey(res.text);
    });

    it('templates: a refused key is a 502 that names the problem, not the key', async () => {
      fake.templates = () =>
        json(401, {
          statusCode: 401,
          message: `Invalid public api key ${API_KEY}`,
        });
      const res = await (
        await as(on, UserRole.SALES_AGENT)
      )
        .get(TEMPLATES)
        .expect(502);
      expect((res.body as { message: string }).message).toBe(
        'DoubleTick refused the API key.',
      );
      expectNoKey(res.text);
    });
  });

  describe('sending from a lead', () => {
    it('ENQUEUED: one send under our id, from the configured number with its "+", counted and audited', async () => {
      const id = randomUUID();
      const res = await (
        await as(on, UserRole.SALES_AGENT)
      )
        .post(SEND(), body(id))
        .expect(200);
      expect(res.body).toMatchObject({
        providerMessageId: id,
        status: 'ENQUEUED',
        templateName: 'test_2',
        content: 'sample test',
        source: 'DoubleTick',
        failureReason: null,
      });
      expect(Object.keys(res.body as object).sort()).toEqual(
        [
          'content',
          'failureReason',
          'id',
          'providerMessageId',
          'sentAt',
          'sentBy',
          'source',
          'status',
          'templateName',
        ].sort(),
      );
      expect(sends).toHaveLength(1);
      expect(sends[0].auth).toBe(API_KEY);
      expect(sends[0].body).toMatchObject({
        from: `+${WABA}`,
        to: `+${LEAD_PHONE}`,
        messageId: id,
        content: { templateName: 'test_2', language: 'en' },
      });
      expect(db.leadRow.whatsappAttempts).toBe(1);
      expect(db.audits.map((a) => a.action)).toEqual(['WHATSAPP_SENT']);
      expectNoKey(res.text);
    });

    it('sends an image-header template with its stored media link', async () => {
      await (
        await as(on, UserRole.SALES_AGENT)
      )
        .post(
          SEND(),
          body(randomUUID(), { templateName: 'ambre_order_now_flow' }),
        )
        .expect(200);
      expect(
        (sends[0].body.content as { templateData: unknown }).templateData,
      ).toEqual({
        header: {
          type: 'IMAGE',
          mediaUrl: 'https://media.example.test/ambre.jpeg',
        },
        body: { placeholders: [] },
      });
    });

    it('a FAILED entry in a 201 is FAILED with the reason, never counted (F1)', async () => {
      fake.send = () =>
        json(201, [{ status: 'FAILED', errorMessage: 'Template not found' }]);
      const res = await (
        await as(on, UserRole.SALES_AGENT)
      )
        .post(SEND(), body(randomUUID()))
        .expect(200);
      expect(res.body).toMatchObject({
        status: 'FAILED',
        failureReason:
          'DoubleTick did not accept the message: Template not found',
      });
      expect(db.leadRow.whatsappAttempts).toBe(0);
      expect(db.audits).toHaveLength(0);
    });

    it('a 4xx refusal is FAILED with the reason, the key never echoed', async () => {
      fake.send = () =>
        json(400, { statusCode: 400, message: `invalid recipient ${API_KEY}` });
      const res = await (
        await as(on, UserRole.SALES_AGENT)
      )
        .post(SEND(), body(randomUUID()))
        .expect(200);
      expect((res.body as Item).status).toBe('FAILED');
      expect((res.body as Item).failureReason).toBe(
        'DoubleTick refused the request: invalid recipient [redacted]',
      );
      expect(db.leadRow.whatsappAttempts).toBe(0);
    });

    it.each([
      ['a 5xx', () => json(503, { statusCode: 503 })],
      [
        'an unreadable 201',
        () => Promise.resolve(new Response('', { status: 201 })),
      ],
      [
        'no answer in time',
        () =>
          Promise.reject(
            Object.assign(new Error('t'), { name: 'TimeoutError' }),
          ),
      ],
    ])(
      '%s leaves the message PENDING and uncounted (F1)',
      async (_, answer) => {
        fake.send = answer;
        const res = await (
          await as(on, UserRole.SALES_AGENT)
        )
          .post(SEND(), body(randomUUID()))
          .expect(200);
        expect((res.body as Item).status).toBe('PENDING');
        expect(db.leadRow.whatsappAttempts).toBe(0);
      },
    );

    it('timeout and retry: the same id asks DoubleTick and never sends twice; counted once (F2)', async () => {
      const id = randomUUID();
      const api = await as(on, UserRole.SALES_AGENT);
      fake.send = () =>
        Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' }));
      await api.post(SEND(), body(id)).expect(200);
      fake.status = (messageId) =>
        messageId === id
          ? json(200, {
              messageId: id,
              sentAt: new Date().toISOString(),
              deliveredAt: null,
              readAt: null,
              failedAt: null,
            })
          : json(404, {});
      const retried = await api.post(SEND(), body(id)).expect(200);
      const again = await api.post(SEND(), body(id)).expect(200);
      expect(retried.body).toMatchObject({
        providerMessageId: id,
        status: 'SENT',
      });
      expect(again.body).toMatchObject({
        providerMessageId: id,
        status: 'SENT',
      });
      expect(templateSends()).toBe(1);
      expect(db.leadRow.whatsappAttempts).toBe(1);
      expect(db.audits).toHaveLength(1);
    });

    it('duplicate submission: the same id twice at once sends one message', async () => {
      const id = randomUUID();
      const api = await as(on, UserRole.SALES_AGENT);
      const [one, two] = await Promise.all([
        api.post(SEND(), body(id)),
        api.post(SEND(), body(id)),
      ]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect((one.body as Item).providerMessageId).toBe(id);
      expect((two.body as Item).providerMessageId).toBe(id);
      expect(templateSends()).toBe(1);
      expect(db.rows).toHaveLength(1);
    });

    it('pending: another id while a message is unconfirmed answers with that one and sends nothing (F2)', async () => {
      const first = randomUUID();
      const api = await as(on, UserRole.SALES_AGENT);
      fake.send = () =>
        Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' }));
      await api.post(SEND(), body(first)).expect(200);
      const res = await api.post(SEND(), body(randomUUID())).expect(200);
      expect(res.body).toMatchObject({
        providerMessageId: first,
        status: 'PENDING',
      });
      expect(templateSends()).toBe(1);
    });

    it('not found: PENDING within the grace period, FAILED after it, never counted (F3)', async () => {
      const id = randomUUID();
      const api = await as(on, UserRole.SALES_AGENT);
      fake.send = () =>
        Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' }));
      await api.post(SEND(), body(id)).expect(200);
      await api
        .post(SEND(), body(id))
        .expect(200)
        .expect((res) => expect((res.body as Item).status).toBe('PENDING'));
      db.rows[0].createdAt = new Date(Date.now() - NOT_FOUND_GRACE_MS - 1_000);
      const res = await api.post(SEND(), body(id)).expect(200);
      expect(res.body).toMatchObject({
        status: 'FAILED',
        failureReason:
          'DoubleTick has no record of this message, so it was not sent.',
      });
      expect(templateSends()).toBe(1);
      expect(db.leadRow.whatsappAttempts).toBe(0);
    });
  });

  describe('the Whatsapp Log', () => {
    it("lists the lead's messages newest first, with no internal ids", async () => {
      const api = await as(on, UserRole.SALES_AGENT);
      const first = randomUUID();
      const second = randomUUID();
      await api.post(SEND(), body(first)).expect(200);
      fake.send = () =>
        json(201, [{ status: 'FAILED', errorMessage: 'Template paused' }]);
      await api
        .post(SEND(), body(second, { templateName: 'ambre_order_now_flow' }))
        .expect(200);
      const res = await api.get(LOG()).expect(200);
      expect(
        (res.body as { providerMessageId: string; status: string }[]).map(
          (m) => [m.providerMessageId, m.status],
        ),
      ).toEqual([
        [second, 'FAILED'],
        [first, 'ENQUEUED'],
      ]);
      expect(res.text).not.toContain('dtMessageId');
      expect(res.text).not.toContain('sentById');
      expect(res.text).not.toContain(LEAD_PHONE);
    });
  });
});

import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { UserRole } from '../src/generated/prisma/client';
import { createE2EApp, E2EAgent } from './e2e-app';

/**
 * Contract smoke test for GET /api/calls/summary (CALL-03.1).
 *
 * Only the input guard is exercised — an invalid `from` date is rejected by the
 * ValidationPipe before the service touches the database, so it runs under the
 * Jest VM where the Prisma driver adapter does not (see STATUS.md). The scoped
 * aggregation is covered by the service unit tests and a live HTTP run.
 */
describe('Call summary (e2e)', () => {
  let app: INestApplication<App>;
  let api: E2EAgent;

  beforeAll(async () => {
    ({ app, api } = await createE2EApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects a summary read with an invalid from date', async () => {
    await api.get('/api/calls/summary?from=not-a-date').expect(400);
  });

  it('rejects a leaderboard read with an invalid from date', async () => {
    await api.get('/api/calls/leaderboard?from=not-a-date').expect(400);
  });

  it('rejects a call log read with an out-of-range page size', async () => {
    await api.get('/api/calls/log?size=0').expect(400);
  });

  // A malformed id is a 400 from the pipe, not a 500 from the uuid column (ADR-0095).
  it('rejects a flag change for a non-uuid id', async () => {
    await api
      .patch('/api/calls/not-a-uuid/flag')
      .send({ flagged: true })
      .expect(400);
  });
});

/**
 * 3CX A1 through the real guards, on an in-memory stand-in for the database (the Prisma driver
 * adapter does not run under the Jest VM). Who reaches the Lead Detail Call Log, and who gets a
 * recording link from the Recent Call Log. Lead scoping itself is in the service unit tests.
 */
describe('Calls, 3CX A1 (e2e, stand-in database)', () => {
  const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
  const LEAD_ID = '33333333-3333-4333-8333-333333333333';
  const OTHER_LEAD_ID = '44444444-4444-4444-8444-444444444444';
  const RECORDING = 'https://recordings.invalid/a1.mp3';
  const call = {
    id: '55555555-5555-4555-8555-555555555555',
    leadId: LEAD_ID,
    phone: '971501234567',
    startedAt: new Date('2026-11-26T08:00:00.000Z'),
    direction: 'INBOUND',
    outcome: 'NO_ANSWER',
    duration: 0,
    leadNotes: null,
    callNotes: 'asked for a callback',
    audioUrl: RECORDING,
    flagged: false,
    agent: { name: 'Agent One' },
    lead: {
      name: 'Acme',
      status: 'New',
      source: null,
      pipeline: 'Lead Pipeline',
      assignments: [],
      tags: [],
    },
  };
  const standIn: Record<string, unknown> = {
    $queryRaw: () => Promise.resolve([]),
    $transaction: (ops: unknown) => Promise.all(ops as Promise<unknown>[]),
    // No pipeline is closed to the caller (CurrentUserService reads this on every request).
    pipeline: { findMany: () => Promise.resolve([]) },
    lead: {
      findFirst: ({ where }: { where: { AND: { id?: string }[] } }) =>
        Promise.resolve(where.AND[1].id === LEAD_ID ? { id: LEAD_ID } : null),
    },
    call: {
      findMany: () => Promise.resolve([call]),
      count: () => Promise.resolve(1),
    },
    activity: { groupBy: () => Promise.resolve([]) },
  };

  let app: INestApplication<App>;
  const as = async (role: UserRole) => {
    const token = await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' });
    return (url: string) =>
      request(app.getHttpServer())
        .get(url)
        .set('Cookie', `access_token=${token}`);
  };
  const FROM = '2026-11-26T00:00:00.000Z';
  const TO = '2026-11-27T00:00:00.000Z';

  beforeAll(async () => {
    ({ app } = await createE2EApp(undefined, undefined, standIn));
  });

  afterAll(async () => {
    await app.close();
  });

  describe('GET /api/leads/:id/calls', () => {
    it.each([
      UserRole.SUPERADMIN,
      UserRole.SALES_MANAGER,
      UserRole.SALES_AGENT,
      UserRole.CUSTOMER_SERVICE_AGENT,
      UserRole.MARKETING_ANALYST,
    ])(
      'answers %s with the lead’s calls in the P-4 shape, no recording link',
      async (role) => {
        const res = await (
          await as(role)
        )(`/api/leads/${LEAD_ID}/calls`).expect(200);
        expect(res.body).toEqual([
          {
            id: call.id,
            startedAt: '2026-11-26T08:00:00.000Z',
            direction: 'INBOUND',
            phone: '971501234567',
            callType: 'MISSED',
            duration: 0,
            agentName: 'Agent One',
            callNotes: 'asked for a callback',
          },
        ]);
        expect(JSON.stringify(res.body)).not.toContain(RECORDING);
      },
    );

    it.each([
      UserRole.LOGISTICS_MANAGER,
      UserRole.LOGISTICS_EXECUTIVE,
      UserRole.ACCOUNTS_EXECUTIVE,
      UserRole.QC,
      // MIS reaches no route while the permission check observes only, as shipped (ADR-0102).
      UserRole.MIS,
    ])('refuses %s with 403', async (role) => {
      await (await as(role))(`/api/leads/${LEAD_ID}/calls`).expect(403);
    });

    it('answers 404 for a lead outside the caller’s scope', async () => {
      await (
        await as(UserRole.SALES_AGENT)
      )(`/api/leads/${OTHER_LEAD_ID}/calls`).expect(404);
    });

    it('answers 400 for a malformed lead id and 401 without a session', async () => {
      await (
        await as(UserRole.SALES_AGENT)
      )('/api/leads/not-a-uuid/calls').expect(400);
      await request(app.getHttpServer())
        .get(`/api/leads/${LEAD_ID}/calls`)
        .expect(401);
    });
  });

  describe('Recording links on GET /api/calls/log (Q11)', () => {
    it.each([
      [UserRole.SUPERADMIN, RECORDING],
      [UserRole.SALES_MANAGER, RECORDING],
      [UserRole.SALES_AGENT, null],
      [UserRole.CUSTOMER_SERVICE_AGENT, null],
      [UserRole.MARKETING_ANALYST, null],
    ])('gives %s the link %s', async (role, expected) => {
      const res = await (
        await as(role)
      )(`/api/calls/log?from=${FROM}&to=${TO}`).expect(200);
      expect(
        (res.body as { rows: { audioUrl: unknown }[] }).rows[0].audioUrl,
      ).toBe(expected);
    });
  });
});

/**
 * 3CX A1, the API contracts the screens read: the Call summary payload and the Call Status
 * settings, through the real guards and pipes on an in-memory stand-in for the database. The same
 * paths run against PostgreSQL in test/harness/a1-calls-scope.cjs.
 */
describe('Call summary and Call Status, 3CX A1 (e2e, stand-in database)', () => {
  const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SETTING_ID = '66666666-6666-4666-8666-666666666666';
  const LEGACY = [
    {
      providerStatus: 'ANSWERED',
      defaultName: 'ANSWERED',
      customName: 'Connected',
    },
    { providerStatus: 'BUSY', defaultName: 'BUSY', customName: 'Line busy' },
  ];
  const SUMMARY_KEYS = [
    'freshCalls',
    'followUpCallsCompleted',
    'totalCalls',
    'uniqueCalls',
    'totalCallMinutes',
    'averageCallTime',
    'callConnectPct',
    'outboundCalls',
    'inboundCalls',
    'missedCalls',
    'abandonedCalls',
  ];
  let stored: unknown = LEGACY;
  const standIn: Record<string, unknown> = {
    // The settings save locks its row first; nothing else here reads raw SQL.
    $queryRaw: (query: TemplateStringsArray) =>
      Promise.resolve(
        query.join('').includes('FOR UPDATE') ? [{ value: stored }] : [],
      ),
    $transaction: (work: unknown) =>
      typeof work === 'function'
        ? (work as (tx: unknown) => Promise<unknown>)(standIn)
        : Promise.all(work as Promise<unknown>[]),
    pipeline: { findMany: () => Promise.resolve([]) },
    appSetting: {
      findUnique: () => Promise.resolve({ value: stored }),
      upsert: ({ update }: { update: { value: unknown } }) => {
        stored = update.value;
        return Promise.resolve({ id: SETTING_ID });
      },
    },
    auditEvent: { createMany: () => Promise.resolve({ count: 1 }) },
    call: {
      count: () => Promise.resolve(3),
      aggregate: () => Promise.resolve({ _sum: { duration: 300 } }),
      // Two spellings of one number; the Fresh Calls lookups get one lead seen before.
      groupBy: ({ by }: { by: string[] }) =>
        Promise.resolve(
          by[0] === 'phone'
            ? [{ phone: '+971 50 123 4567' }, { phone: '00971501234567' }]
            : [{ leadId: '33333333-3333-4333-8333-333333333333' }],
        ),
    },
    activity: { count: () => Promise.resolve(0) },
  };

  let app: INestApplication<App>;
  const cookie = async (role: UserRole) =>
    `access_token=${await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' })}`;

  beforeAll(async () => {
    ({ app } = await createE2EApp(undefined, undefined, standIn));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    stored = LEGACY;
  });

  it('returns the eleven summary KPIs, each a value and a change, Unique Calls by number', async () => {
    const res = await request(app.getHttpServer())
      .get(
        '/api/calls/summary?from=2026-11-26T00:00:00.000Z&to=2026-11-27T00:00:00.000Z',
      )
      .set('Cookie', await cookie(UserRole.SUPERADMIN))
      .expect(200);
    const body = res.body as Record<
      string,
      { value: unknown; changePct: unknown }
    >;

    expect(Object.keys(body).sort()).toEqual([...SUMMARY_KEYS].sort());
    for (const key of SUMMARY_KEYS) {
      expect(typeof body[key].value).toBe('number');
      expect(
        body[key].changePct === null || typeof body[key].changePct === 'number',
      ).toBe(true);
    }
    expect(body.uniqueCalls.value).toBe(1);
    // P-2: the API keeps returning a number; only the card reads "Not Available".
    expect(typeof body.abandonedCalls.value).toBe('number');
  });

  it('lists the four call types in order, without carrying a legacy name over', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/settings/call-tracking/call-statuses')
      .set('Cookie', await cookie(UserRole.SUPERADMIN))
      .expect(200);

    expect(res.body).toEqual([
      {
        providerStatus: 'INBOUND',
        defaultName: 'INBOUND',
        customName: 'INBOUND',
      },
      { providerStatus: 'MISSED', defaultName: 'MISSED', customName: 'MISSED' },
      {
        providerStatus: 'OUTBOUND',
        defaultName: 'OUTBOUND',
        customName: 'OUTBOUND',
      },
      {
        providerStatus: 'NOT_ANSWERED',
        defaultName: 'NOT ANSWERED',
        customName: 'NOT ANSWERED',
      },
    ]);
  });

  it.each([
    'ANSWERED',
    'BUSY',
    'NO_ANSWER',
    'CONGESTION',
    'CHANUNAVAIL',
    'CANCEL',
  ])(
    'refuses a rename of the retired status %s with 404 and writes nothing',
    async (retired) => {
      await request(app.getHttpServer())
        .patch(`/api/settings/call-tracking/call-statuses/${retired}`)
        .set('Cookie', await cookie(UserRole.SUPERADMIN))
        .send({ customName: 'x' })
        .expect(404);
      expect(stored).toBe(LEGACY);
    },
  );

  it('renames a call type and keeps the legacy names in the stored row', async () => {
    const res = await request(app.getHttpServer())
      .patch('/api/settings/call-tracking/call-statuses/MISSED')
      .set('Cookie', await cookie(UserRole.SUPERADMIN))
      .send({ customName: 'Missed call' })
      .expect(200);

    expect(
      (res.body as { providerStatus: string; customName: string }[]).map(
        (row) => [row.providerStatus, row.customName],
      ),
    ).toEqual([
      ['INBOUND', 'INBOUND'],
      ['MISSED', 'Missed call'],
      ['OUTBOUND', 'OUTBOUND'],
      ['NOT_ANSWERED', 'NOT ANSWERED'],
    ]);
    expect((stored as unknown[]).slice(4)).toEqual(LEGACY);
  });

  it('keeps the Call Status settings to Admin', async () => {
    await request(app.getHttpServer())
      .get('/api/settings/call-tracking/call-statuses')
      .set('Cookie', await cookie(UserRole.SALES_MANAGER))
      .expect(403);
  });
});

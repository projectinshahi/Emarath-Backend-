import { NotFoundException } from '@nestjs/common';
import {
  CallDirection,
  CallOutcome,
  UserRole,
} from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { CallLogService } from './call-log.service';
import { CallLogQueryDto } from './dto/call-log-query.dto';

const USER_ID = '22222222-2222-2222-2222-222222222222';
const LEAD_ID = '11111111-1111-1111-1111-111111111111';
const CALL_ID = '44444444-4444-4444-4444-444444444444';
const TAG_ID = '55555555-5555-5555-5555-555555555555';
const FROM = '2026-07-27T00:00:00.000Z';
const TO = '2026-07-28T00:00:00.000Z';

type Where = {
  outcome?: CallOutcome;
  agentId?: string;
  flagged?: boolean;
  startedAt?: { gte: Date; lt: Date };
  lead?: Record<string, unknown>;
  OR?: unknown[];
};

function callRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CALL_ID,
    leadId: LEAD_ID,
    phone: '+971500000000',
    startedAt: new Date('2026-07-27T09:00:00.000Z'),
    outcome: CallOutcome.ANSWERED,
    direction: CallDirection.OUTBOUND,
    leadNotes: 'lead note',
    callNotes: 'call note',
    audioUrl: null,
    flagged: false,
    lead: {
      name: 'Acme',
      status: 'New',
      source: 'Broadcast',
      pipeline: 'Lead Pipeline',
      assignments: [{ user: { id: USER_ID, name: 'Agent One' } }],
      tags: [{ tag: { id: TAG_ID, name: 'VIP' } }],
    },
    ...overrides,
  };
}

function makeService(
  rows: Record<string, unknown>[] = [callRow()],
  total = 1,
  followUps: { leadId: string; _min: { dueAt: Date | null } }[] = [],
  role: UserRole = UserRole.SUPERADMIN,
) {
  const callFindMany = jest.fn().mockResolvedValue(rows);
  const callCount = jest.fn().mockResolvedValue(total);
  const activityGroupBy = jest.fn().mockResolvedValue(followUps);
  // The Lead Detail Call Log's scope check: the lead is in scope unless a test says otherwise.
  const leadFindFirst = jest.fn().mockResolvedValue({ id: LEAD_ID });
  // $transaction receives the ops array; resolve it to [rows, total].
  const $transaction = jest.fn(() => Promise.resolve([rows, total]));

  const prisma = {
    call: { findMany: callFindMany, count: callCount },
    activity: { groupBy: activityGroupBy },
    lead: { findFirst: leadFindFirst },
    $transaction,
  } as unknown as PrismaService;
  const currentUser = {
    resolve: jest.fn().mockResolvedValue({ id: USER_ID, role }),
  } as unknown as CurrentUserService;

  const service = new CallLogService(prisma, currentUser);
  return { service, callFindMany, activityGroupBy, leadFindFirst };
}

function query(overrides: Partial<CallLogQueryDto> = {}): CallLogQueryDto {
  return { from: FROM, to: TO, page: 1, size: 20, ...overrides };
}

describe('CallLogService.getLog', () => {
  it('returns a page of rows with all backlog fields + direction + total (AC1/AC2/AC3)', async () => {
    const { service } = makeService([callRow()], 1, [
      {
        leadId: LEAD_ID,
        _min: { dueAt: new Date('2026-07-30T09:00:00.000Z') },
      },
    ]);
    const result = await service.getLog(query());
    expect(result).toMatchObject({ total: 1, page: 1, size: 20 });
    expect(result.rows[0]).toMatchObject({
      leadId: LEAD_ID,
      leadName: 'Acme',
      phone: '+971500000000',
      outcome: CallOutcome.ANSWERED,
      direction: CallDirection.OUTBOUND,
      leadStatus: 'New',
      leadNotes: 'lead note',
      callNotes: 'call note',
      nextFollowUp: new Date('2026-07-30T09:00:00.000Z'),
    });
  });

  it('flattens the lead-derived columns the log offers', async () => {
    const { service } = makeService();
    const [row] = (await service.getLog(query())).rows;
    expect(row).toMatchObject({
      leadSource: 'Broadcast',
      leadPipeline: 'Lead Pipeline',
      assignedTo: [{ id: USER_ID, name: 'Agent One' }],
      tags: [{ id: TAG_ID, name: 'VIP' }],
      audioUrl: null,
      flagged: false,
    });
  });

  it.each(Object.values(UserRole))(
    'returns a recording link to Admin and Sales Manager only (Q11) — %s',
    async (role) => {
      const url = 'https://recordings.invalid/call.mp3';
      const { service } = makeService(
        [callRow({ audioUrl: url })],
        1,
        [],
        role,
      );
      const [row] = (await service.getLog(query())).rows;
      const allowed =
        role === UserRole.SUPERADMIN || role === UserRole.SALES_MANAGER;
      expect(row.audioUrl).toBe(allowed ? url : null);
    },
  );

  it('orders chronologically (most recent first) and paginates (AC1, §8)', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ page: 3, size: 25 }));
    const args = (callFindMany.mock.calls as unknown[][])[0][0] as {
      orderBy: unknown;
      skip: number;
      take: number;
    };
    expect(args.orderBy).toEqual([{ startedAt: 'desc' }]);
    expect(args.skip).toBe(50); // (3 - 1) × 25
    expect(args.take).toBe(25);
  });

  it('filters by outcome when supplied (AC4)', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ outcome: CallOutcome.NO_ANSWER }));
    const { where } = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(where.outcome).toBe(CallOutcome.NO_ANSWER);
  });

  it('searches by lead name or phone (AC4)', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ search: 'acme' }));
    const { where } = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(where.OR).toEqual([
      { lead: { name: { contains: 'acme', mode: 'insensitive' } } },
      { phone: { contains: 'acme' } },
    ]);
  });

  it('filters by lead status, merged into the scoped lead relation (CALL-06.1)', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ leadStatus: 'HOT' }));
    const { where } = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(where.lead).toMatchObject({ deletedAt: null, status: 'HOT' });
  });

  it('restricts to flagged calls only when asked, and to neither otherwise', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ flagged: true }));
    const flagged = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(flagged.where.flagged).toBe(true);

    const off = makeService();
    await off.service.getLog(query({ flagged: false }));
    const unflagged = (off.callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    // Never `flagged: false` — an unset checkbox shows both kinds.
    expect(unflagged.where.flagged).toBeUndefined();
  });

  it('orders by call timing by default and by duration on the other Time Metric', async () => {
    const timing = makeService();
    await timing.service.getLog(query({}));
    const byTiming = (timing.callFindMany.mock.calls as unknown[][])[0][0] as {
      orderBy: unknown;
    };
    expect(byTiming.orderBy).toEqual([{ startedAt: 'desc' }]);

    const duration = makeService();
    await duration.service.getLog(query({ timeMetric: 'CALL_DURATION' }));
    const byDuration = (
      duration.callFindMany.mock.calls as unknown[][]
    )[0][0] as {
      orderBy: unknown;
    };
    // Longest first, with the chronological tiebreak that keeps paging stable.
    expect(byDuration.orderBy).toEqual([
      { duration: 'desc' },
      { startedAt: 'desc' },
    ]);
  });

  it('filters by agent when supplied (CALL-06.1)', async () => {
    const { service, callFindMany } = makeService();
    await service.getLog(query({ agentId: USER_ID }));
    const { where } = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(where.agentId).toBe(USER_ID);
  });

  it('scopes the log to the caller for a sales agent (AC5)', async () => {
    const { service, callFindMany } = makeService(
      [],
      0,
      [],
      UserRole.SALES_AGENT,
    );
    await service.getLog(query());
    const { where } = (callFindMany.mock.calls as unknown[][])[0][0] as {
      where: Where;
    };
    expect(where.lead).toMatchObject({
      assignments: { some: { userId: USER_ID } },
    });
  });

  it('returns a null next-follow-up when the lead has none', async () => {
    const { service } = makeService([callRow()], 1, []);
    const result = await service.getLog(query());
    expect(result.rows[0].nextFollowUp).toBeNull();
  });
});

describe('CallLogService.forLead (Lead Detail Call Log)', () => {
  const AGENT = { name: 'Agent One' };
  function leadCall(overrides: Record<string, unknown> = {}) {
    return {
      id: CALL_ID,
      startedAt: new Date('2026-07-27T09:00:00.000Z'),
      direction: CallDirection.INBOUND,
      outcome: CallOutcome.ANSWERED,
      phone: '971500000000',
      duration: 95,
      callNotes: 'asked for a callback',
      agent: AGENT,
      ...overrides,
    };
  }

  it('answers 404 for a lead outside the caller’s scope, reading no call', async () => {
    const { service, leadFindFirst, callFindMany } = makeService(
      [],
      0,
      [],
      UserRole.SALES_AGENT,
    );
    leadFindFirst.mockResolvedValue(null);
    await expect(service.forLead(LEAD_ID)).rejects.toThrow(NotFoundException);
    expect(callFindMany).not.toHaveBeenCalled();
  });

  it('checks the lead against the caller’s lead scope (an agent: assigned leads only)', async () => {
    const { service, leadFindFirst } = makeService(
      [],
      0,
      [],
      UserRole.SALES_AGENT,
    );
    await service.forLead(LEAD_ID);
    const [args] = leadFindFirst.mock.calls[0] as [
      { where: { AND: Record<string, unknown>[] } },
    ];
    expect(args.where.AND).toContainEqual({ id: LEAD_ID });
    expect(args.where.AND[0]).toMatchObject({
      assignments: { some: { userId: USER_ID } },
    });
  });

  it('reads that lead’s calls through the call scope, newest first, at most 100', async () => {
    const { service, callFindMany } = makeService(
      [],
      0,
      [],
      UserRole.SALES_AGENT,
    );
    await service.forLead(LEAD_ID);
    const [args] = callFindMany.mock.calls[0] as [
      {
        where: {
          leadId: string;
          deletedAt: null;
          lead: Record<string, unknown>;
        };
        orderBy: unknown;
        take: number;
      },
    ];
    expect(args.where).toMatchObject({
      leadId: LEAD_ID,
      deletedAt: null,
      lead: { assignments: { some: { userId: USER_ID } } },
    });
    expect(args.orderBy).toEqual([{ startedAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(100);
  });

  it('maps each call to the P-4 columns, with its 3CX call type', async () => {
    const { service } = makeService([
      leadCall(),
      leadCall({ id: 'c2', outcome: CallOutcome.NO_ANSWER }),
      leadCall({ id: 'c3', direction: CallDirection.OUTBOUND }),
      leadCall({
        id: 'c4',
        direction: CallDirection.OUTBOUND,
        outcome: CallOutcome.BUSY,
      }),
    ]);
    const rows = await service.forLead(LEAD_ID);
    expect(rows.map((row) => row.callType)).toEqual([
      'INBOUND',
      'MISSED',
      'OUTBOUND',
      'NOT_ANSWERED',
    ]);
    expect(rows[0]).toEqual({
      id: CALL_ID,
      startedAt: new Date('2026-07-27T09:00:00.000Z'),
      direction: CallDirection.INBOUND,
      phone: '971500000000',
      callType: 'INBOUND',
      duration: 95,
      agentName: 'Agent One',
      callNotes: 'asked for a callback',
    });
  });

  it('never returns a recording link, even to Admin', async () => {
    const { service, callFindMany } = makeService(
      [leadCall({ audioUrl: 'https://recordings.invalid/x.mp3' })],
      1,
      [],
      UserRole.SUPERADMIN,
    );
    const [row] = await service.forLead(LEAD_ID);
    expect(row).not.toHaveProperty('audioUrl');
    const [args] = callFindMany.mock.calls[0] as [
      { select: Record<string, unknown> },
    ];
    expect(args.select).not.toHaveProperty('audioUrl');
  });
});

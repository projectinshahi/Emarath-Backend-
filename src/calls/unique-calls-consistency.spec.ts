import {
  CallDirection,
  CallOutcome,
  UserRole,
} from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { CallActivityService } from '../dashboard/call-activity.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { CallLeaderboardService } from './call-leaderboard.service';
import { CallSummaryService } from './call-summary.service';

// 3CX A1 decision P-1: the Call Dashboard, its leaderboard and the main Dashboard's
// Call Activity Board count Unique Calls the same way, from the same calls.

const AGENT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const AGENT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FROM = '2026-11-26T00:00:00.000Z';
const TO = '2026-11-27T00:00:00.000Z';

type Row = {
  agentId: string;
  leadId: string;
  phone: string;
  direction: CallDirection;
  outcome: CallOutcome;
  duration: number;
  startedAt: Date;
};

const at = new Date('2026-11-26T09:00:00.000Z');
const call = (agentId: string, leadId: string, phone: string): Row => ({
  agentId,
  leadId,
  phone,
  direction: CallDirection.OUTBOUND,
  outcome: CallOutcome.ANSWERED,
  duration: 60,
  startedAt: at,
});

const ROWS: Row[] = [
  // Agent A: one number in three spellings, on two leads → 1; a second number → 2.
  call(AGENT_A, 'lead-1', '+971 50 123 4567'),
  call(AGENT_A, 'lead-1', '00971501234567'),
  call(AGENT_A, 'lead-2', '971501234567'),
  call(AGENT_A, 'lead-3', '971559876543'),
  // Agent B: Agent A's number counts for B too → 1.
  call(AGENT_B, 'lead-1', '971-50-123-4567'),
];

type Where = {
  agentId?: string;
  direction?: CallDirection;
  outcome?: CallOutcome | { not: CallOutcome };
  duration?: number;
  startedAt?: { gte?: Date; lt?: Date };
  leadId?: { in: string[] };
};

function matches(row: Row, where: Where): boolean {
  const { outcome, startedAt } = where;
  if (where.agentId && row.agentId !== where.agentId) return false;
  if (where.direction && row.direction !== where.direction) return false;
  if (typeof outcome === 'string' && row.outcome !== outcome) return false;
  if (typeof outcome === 'object' && row.outcome === outcome.not) return false;
  if (where.duration !== undefined && row.duration !== where.duration)
    return false;
  if (startedAt?.gte && row.startedAt < startedAt.gte) return false;
  if (startedAt?.lt && row.startedAt >= startedAt.lt) return false;
  if (where.leadId && !where.leadId.in.includes(row.leadId)) return false;
  return true;
}

function fakePrisma(rows: Row[]): PrismaService {
  const pick = (where: Where) => rows.filter((row) => matches(row, where));
  return {
    call: {
      count: ({ where }: { where: Where }) =>
        Promise.resolve(pick(where).length),
      aggregate: ({ where }: { where: Where }) =>
        Promise.resolve({
          _sum: { duration: pick(where).reduce((s, r) => s + r.duration, 0) },
        }),
      groupBy: ({ by, where }: { by: (keyof Row)[]; where: Where }) => {
        const groups = new Map<string, Row[]>();
        for (const row of pick(where)) {
          const key = by.map((field) => String(row[field])).join('|');
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        return Promise.resolve(
          [...groups.values()].map((group) => ({
            ...Object.fromEntries(by.map((field) => [field, group[0][field]])),
            _count: { _all: group.length },
            _sum: { duration: group.reduce((s, r) => s + r.duration, 0) },
          })),
        );
      },
    },
    activity: { count: () => Promise.resolve(0) },
    user: {
      findMany: () =>
        Promise.resolve([
          { id: AGENT_A, name: 'Ansar', avatarKey: null },
          { id: AGENT_B, name: 'Beth', avatarKey: null },
        ]),
    },
  } as unknown as PrismaService;
}

describe('Unique Calls consistency (3CX A1, P-1)', () => {
  const prisma = fakePrisma(ROWS);
  const currentUser = {
    resolve: jest
      .fn()
      .mockResolvedValue({ id: AGENT_A, role: UserRole.SUPERADMIN }),
  } as unknown as CurrentUserService;
  const leaderboard = new CallLeaderboardService(prisma, currentUser);
  const summary = new CallSummaryService(prisma, currentUser);
  const board = new CallActivityService(
    prisma,
    {} as StorageService,
    leaderboard,
  );

  it.each([
    [AGENT_A, 2],
    [AGENT_B, 1],
  ])(
    'agent %s: Call Dashboard card, leaderboard and Dashboard board all read %i',
    async (agentId, expected) => {
      const card = await summary.getSummary({ from: FROM, to: TO, agentId });
      const entries = await leaderboard.getLeaderboard({ from: FROM, to: TO });
      const page = await board.getCallActivity({ from: FROM, to: TO });

      expect(card.uniqueCalls.value).toBe(expected);
      expect(entries.find((e) => e.agentId === agentId)?.uniqueCalls).toBe(
        expected,
      );
      expect(page.rows.find((r) => r.agentId === agentId)?.uniqueCalls).toBe(
        expected,
      );
    },
  );

  it('counts a number two agents dialled once on the unfiltered card', async () => {
    const card = await summary.getSummary({ from: FROM, to: TO });
    expect(card.uniqueCalls.value).toBe(2);
  });
});

import { Injectable } from '@nestjs/common';
import { CallDirection, CallOutcome, Prisma } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { callScopeWhere } from './call-scope';
import { callConnectPct } from './call-connect';
import { resolvePeriod } from './call-period';
import { phoneKey } from './phone-key';
import { CallSummaryQueryDto } from './dto/call-summary-query.dto';

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** One agent's ranked call metrics for the period (CALL-04.1). */
export type LeaderboardEntry = {
  /** The drill-through key (AC4) — the agent's detailed activity is the Call Log (CALL-05.x). */
  agentId: string;
  agentName: string;
  totalCalls: number;
  uniqueCalls: number;
  answeredCalls: number;
  missedCalls: number;
  callConnectPct: number;
  /** Σ talk time in minutes, 2dp — the summary's `totalCallMinutes` rule, per agent. */
  callMinutes: number;
  /**
   * Talk time per *connected* call, 2dp — the summary's `averageCallTime` rule.
   * Divided from the UNROUNDED minutes, which is what makes 3343s over 11 answered
   * calls read 5.07 and not 5.06, exactly as the Workpex board does.
   */
  averageCallTime: number;
};

/**
 * Ranks agents by call volume and quality for the period (CALL-04.1). Reuses the
 * summary's `callScopeWhere` and `resolvePeriod`, so scope and period match the
 * KPIs exactly. Agents are derived from the calls in scope — an agent appears
 * when they have at least one call in the period, mirroring the Workpex board;
 * a team roster of zero-activity agents needs team scoping that does not exist
 * yet (deferred, as in Leads).
 */
@Injectable()
export class CallLeaderboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
  ) {}

  async getLeaderboard(
    query: CallSummaryQueryDto,
  ): Promise<LeaderboardEntry[]> {
    const user = await this.currentUser.resolve();
    const scope = callScopeWhere(user);
    const { start, end } = resolvePeriod(query);
    const where: Prisma.CallWhereInput = {
      ...scope,
      startedAt: { gte: start, lt: end },
      // The Filter popup's "Select User" leg — narrows the board to one agent
      // on top of role scoping, never around it.
      ...(query.agentId ? { agentId: query.agentId } : {}),
    };

    const [totals, answered, missed, contactGroups] = await Promise.all([
      this.prisma.call.groupBy({
        by: ['agentId'],
        where,
        _count: { _all: true },
        // Talk time per agent, so the dashboard's Call Activity Board reads its
        // Call Minutes / AVG Call Time from this one aggregation rather than a
        // second copy of the rule (DASH-05.1 AC3/AC4).
        _sum: { duration: true },
      }),
      this.prisma.call.groupBy({
        by: ['agentId'],
        where: { ...where, outcome: CallOutcome.ANSWERED },
        _count: { _all: true },
      }),
      // Missed = an inbound call not answered (Change Request: "incoming calls
      // not answered"). The video's Missed = 0 while 7 calls went unanswered
      // proves it is inbound-scoped, not total-unanswered.
      this.prisma.call.groupBy({
        by: ['agentId'],
        where: {
          ...where,
          direction: CallDirection.INBOUND,
          outcome: { not: CallOutcome.ANSWERED },
        },
        _count: { _all: true },
      }),
      // One row per (agent, stored number) → distinct numbers per agent, folded
      // by `phoneKey` — the summary's Unique Calls rule (Q09.1), which the
      // Dashboard's Call Activity Board reads through this service too.
      this.prisma.call.groupBy({ by: ['agentId', 'phone'], where }),
    ]);

    const answeredByAgent = new Map(
      answered.map((row) => [row.agentId, row._count._all]),
    );
    const missedByAgent = new Map(
      missed.map((row) => [row.agentId, row._count._all]),
    );
    const numbersByAgent = new Map<string, Set<string>>();
    for (const group of contactGroups) {
      const numbers = numbersByAgent.get(group.agentId) ?? new Set<string>();
      numbers.add(phoneKey(group.phone));
      numbersByAgent.set(group.agentId, numbers);
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: totals.map((row) => row.agentId) } },
      select: { id: true, name: true },
    });
    const nameByAgent = new Map(users.map((u) => [u.id, u.name]));

    return (
      totals
        .map((row): LeaderboardEntry => {
          const totalCalls = row._count._all;
          const answeredCalls = answeredByAgent.get(row.agentId) ?? 0;
          const minutes = (row._sum.duration ?? 0) / 60;
          return {
            agentId: row.agentId,
            agentName: nameByAgent.get(row.agentId) ?? 'Unknown',
            totalCalls,
            uniqueCalls: numbersByAgent.get(row.agentId)?.size ?? 0,
            answeredCalls,
            missedCalls: missedByAgent.get(row.agentId) ?? 0,
            // The one shared Connect % computation (CALL-07.1); zero-safe.
            callConnectPct: callConnectPct(answeredCalls, totalCalls),
            callMinutes: round2(minutes),
            averageCallTime:
              answeredCalls > 0 ? round2(minutes / answeredCalls) : 0,
          };
        })
        // Rank by volume, then quality, then name — a stable, clear order that
        // never breaks on ties (AC5).
        .sort(
          (a, b) =>
            b.totalCalls - a.totalCalls ||
            b.answeredCalls - a.answeredCalls ||
            a.agentName.localeCompare(b.agentName),
        )
    );
  }
}

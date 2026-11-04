import { Prisma, UserRole } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { LeadsByOwnershipReportService } from './leads-by-ownership.service';
import { LeadsByOwnershipQueryDto } from './dto/leads-by-ownership-query.dto';

const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const AGENT_ID = '22222222-2222-2222-2222-222222222222';

const dec = (value: string) => new Prisma.Decimal(value);
const group = (userId: string, count: number) => ({
  userId,
  _count: { _all: count },
});

type MetricKey =
  | 'newCount'
  | 'contactedCount'
  | 'noActivityCount'
  | 'convertedCount'
  | 'lostCount'
  | 'ordersCount';

type Counts = Record<MetricKey, number>;
const counts = (over: Partial<Counts> = {}): Counts => ({
  newCount: 0,
  contactedCount: 0,
  noActivityCount: 0,
  convertedCount: 0,
  lostCount: 0,
  ordersCount: 0,
  ...over,
});

/**
 * Which bucket a stubbed `where` narrows to, read back off its JSON: the service builds
 * each one by ANDing a metric predicate onto the shared scoped where.
 */
function readWhere(where: unknown): {
  unassigned: boolean;
  metric: MetricKey | null;
} {
  const json = JSON.stringify(where);
  return {
    // Only the Unassigned bucket ANDs an empty `none` — noEngagementWhere's are filled.
    unassigned: json.includes('"assignments":{"none":{}}'),
    metric: json.includes('"logisticsOrder":{"isNot":null}')
      ? 'ordersCount'
      : json.includes('"status":"New"')
        ? 'newCount'
        : json.includes('"status":"WON"')
          ? 'convertedCount'
          : json.includes('"status":"LOST"')
            ? 'lostCount'
            : json.includes('"outcome":"ANSWERED"')
              ? 'contactedCount'
              : json.includes('"activities":{"none"')
                ? 'noActivityCount'
                : null,
  };
}

interface Options {
  /** Leads per owner, as `leadAssignment.groupBy` returns them. */
  owners?: ReturnType<typeof group>[];
  /** The distinct scoped lead count — smaller than Σ owners when leads are co-assigned. */
  total?: number;
  byUser?: Record<MetricKey, ReturnType<typeof group>[]>;
  unassigned?: number;
  unassignedMetrics?: Counts;
  unassignedValue?: Prisma.Decimal | null;
  /** The per-assignment amounts (and the lead's stage) the service sums in-app. */
  values?: {
    userId: string;
    lead: { actualAmount: Prisma.Decimal | null; status?: string };
  }[];
  names?: {
    id: string;
    name: string;
    team?: string | null;
    monthlyGoalAmount?: Prisma.Decimal | null;
  }[];
  /** Σ monthly goals per team, as `user.groupBy` returns them. */
  teamGoals?: {
    team: string;
    _sum: { monthlyGoalAmount: Prisma.Decimal | null };
  }[];
  agentGoal?: Prisma.Decimal | null;
  agentMetrics?: Counts;
  role?: UserRole;
  team?: string | null;
  /** Who the caller's target set (`targetMembersWhere`) admits, as the visibility query returns. */
  visible?: string[];
  /**
   * What each team's own leads hold, keyed by team (`'null'` for no team): the service reads a
   * team as the leads with an assignee on it, never as the sum of its owners' rows.
   */
  teamLeads?: Record<string, TeamLeads>;
}

interface TeamLeads {
  count: number;
  metrics: Counts;
  value: Prisma.Decimal;
  won: Prisma.Decimal;
}

/**
 * The team a stubbed `where` narrows to through `teamLeadsWhere`, or undefined for none. The
 * subtotal's team filter is ANDed last, after the caller's scope — which for a manager carries a
 * team filter of its own — so the last match is the subtotal's.
 */
function teamOf(where: unknown): string | undefined {
  const matches = [
    ...JSON.stringify(where).matchAll(
      /"assignments":\{"some":\{"user":\{"team":("[^"]*"|null)\}\}\}/g,
    ),
  ];
  const last = matches.at(-1);
  return last ? String(JSON.parse(last[1])) : undefined;
}

function makeService(options: Options = {}) {
  const {
    owners = [group(A, 7), group(B, 5)],
    total = 10,
    byUser = {
      newCount: [group(A, 2)],
      contactedCount: [group(A, 4)],
      noActivityCount: [group(A, 1)],
      convertedCount: [group(A, 3), group(B, 1)],
      lostCount: [group(B, 2)],
      ordersCount: [group(A, 4)],
    },
    unassigned = 2,
    unassignedMetrics = counts({ newCount: 2, convertedCount: 1 }),
    unassignedValue = dec('500'),
    values = [
      { userId: A, lead: { actualAmount: dec('1500.50') } },
      { userId: A, lead: { actualAmount: null } },
      { userId: B, lead: { actualAmount: dec('2000') } },
    ],
    names = [
      { id: A, name: 'Ansar' },
      { id: B, name: 'Beth' },
    ],
    teamGoals = [],
    agentGoal = null,
    agentMetrics = counts({ convertedCount: 3 }),
    role = UserRole.SUPERADMIN,
    team = null,
    teamLeads = {},
  } = options;
  const visible = options.visible ?? names.map((name) => name.id);

  const groupBy = jest.fn((args: { where: { lead: unknown } }) => {
    const { metric } = readWhere(args.where.lead);
    return Promise.resolve(metric ? byUser[metric] : owners);
  });
  const count = jest.fn((args: { where: unknown }) => {
    const read = readWhere(args.where);
    const team = teamLeads[teamOf(args.where) ?? ''];
    if (team) {
      return Promise.resolve(
        read.metric ? team.metrics[read.metric] : team.count,
      );
    }
    if (read.metric)
      return Promise.resolve(
        read.unassigned
          ? unassignedMetrics[read.metric]
          : agentMetrics[read.metric],
      );
    return Promise.resolve(read.unassigned ? unassigned : total);
  });
  const aggregate = jest.fn((args: { where: unknown }) => {
    const read = readWhere(args.where);
    const team = teamLeads[teamOf(args.where) ?? ''];
    if (team) {
      return Promise.resolve({
        _sum: {
          actualAmount:
            read.metric === 'convertedCount' ? team.won : team.value,
        },
      });
    }
    return Promise.resolve({
      _sum: {
        actualAmount: read.unassigned
          ? unassignedValue
          : // An agent's WON leads hold 4000 of their 9999.
            read.metric === 'convertedCount'
            ? dec('4000')
            : dec('9999'),
      },
    });
  });

  const findMany = jest.fn().mockResolvedValue([]);
  // Σ goals only for the teams asked about, as the grouped query would answer.
  const userGroupBy = jest.fn((args: { where: { team: { in: string[] } } }) =>
    Promise.resolve(
      teamGoals.filter((goal) => args.where.team.in.includes(goal.team)),
    ),
  );
  // The owners query filters by id; the goal-visibility query ANDs the caller's target set onto
  // it and answers with the owners it admits.
  const userFindMany = jest.fn((args: { where: { AND?: unknown } }) =>
    Promise.resolve(
      args.where.AND
        ? names
            .filter((name) => visible.includes(name.id))
            .map(({ id }) => ({ id }))
        : names,
    ),
  );
  const prisma = {
    lead: { count, aggregate, findMany },
    leadAssignment: {
      groupBy,
      findMany: jest.fn().mockResolvedValue(values),
    },
    user: {
      findMany: userFindMany,
      findUnique: jest.fn().mockResolvedValue({
        id: AGENT_ID,
        name: 'Agent Zero',
        monthlyGoalAmount: agentGoal,
      }),
      groupBy: userGroupBy,
    },
    stage: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  } as unknown as PrismaService;

  const currentUser = {
    resolve: jest.fn().mockResolvedValue({ id: AGENT_ID, role, team }),
  } as unknown as CurrentUserService;

  return {
    service: new LeadsByOwnershipReportService(prisma, currentUser),
    groupBy,
    count,
    aggregate,
    findMany,
    userGroupBy,
    userFindMany,
  };
}

const query = (
  over: Partial<LeadsByOwnershipQueryDto> = {},
): LeadsByOwnershipQueryDto => ({ page: 1, size: 25, ...over });

/** Every `where` a stubbed read was given, as JSON. */
function wheres(mock: jest.Mock): string[] {
  return (mock.mock.calls as [{ where: unknown }][]).map((call) =>
    JSON.stringify(call[0].where),
  );
}

/*
  Characterization only (ADR-0085 §B): what each ownership metric counts TODAY, so a
  Logistics-era change to the WON rule cannot move an owner's Converted column unnoticed.
  None of these states what a metric ought to become.
*/
describe('LeadsByOwnershipReportService.summary — the metrics', () => {
  it('counts an owner’s Converted Leads as status WON exactly', async () => {
    const { service, groupBy } = makeService();

    await service.summary(query());

    const asked = wheres(groupBy);
    expect(asked.some((json) => json.includes('"status":"WON"'))).toBe(true);
    // Neither the "Converted" stage nor a QC stage is part of the definition today.
    expect(asked.some((json) => json.includes('Converted'))).toBe(false);
    expect(asked.some((json) => json.includes('QC'))).toBe(false);
  });

  it('borrows every other metric from the report that owns it', async () => {
    const { service, groupBy } = makeService();

    await service.summary(query());

    const asked = wheres(groupBy).join('|');
    expect(asked).toContain('"status":"New"');
    expect(asked).toContain('"status":"LOST"');
    // Contacted = an answered call; No Activity = neither activity nor call.
    expect(asked).toContain('"outcome":"ANSWERED"');
    expect(asked).toContain('"activities":{"none"');
  });

  it('gives each owner the counts their own groups carry, and 0 for a metric they have none of', async () => {
    const { service } = makeService();

    const { rows } = await service.summary(query());

    expect(rows[0]).toMatchObject({
      ownerName: 'Ansar',
      count: 7,
      newCount: 2,
      contactedCount: 4,
      noActivityCount: 1,
      convertedCount: 3,
      lostCount: 0,
    });
    expect(rows[1]).toMatchObject({ ownerName: 'Beth', convertedCount: 1 });
  });

  it('derives conversionRatio from the owner’s own lead count', async () => {
    const { service } = makeService();

    const { rows } = await service.summary(query());

    expect(rows[0].conversionRatio).toBeCloseTo((3 / 7) * 100, 10);
    expect(rows[1].conversionRatio).toBeCloseTo((1 / 5) * 100, 10);
  });

  it('leaves qualifiedRatio null — no qualification exists in Emarath — and targetAchievement null without a goal', async () => {
    const { service } = makeService();

    const { rows } = await service.summary(query());

    expect(rows.every((row) => row.qualifiedRatio === null)).toBe(true);
    expect(rows.every((row) => row.targetAchievement === null)).toBe(true);
  });

  it('sums an owner’s lead value as a decimal string, a missing amount as zero', async () => {
    const { service } = makeService();

    const { rows } = await service.summary(query());

    // 1500.50 + (no amount) = 1500.5 — the null contributes nothing, not NaN.
    expect(rows[0].leadValue).toBe('1500.5');
    expect(rows[1].leadValue).toBe('2000');
  });
});

describe('LeadsByOwnershipReportService.summary — the rows', () => {
  it('counts a co-assigned lead under each of its owners, so rows can outnumber the total', async () => {
    const { service } = makeService();

    const { rows, total } = await service.summary(query());

    // 7 + 5 = 12 owner-rows over 10 distinct leads: two leads carry two owners each.
    expect(rows[0].count + rows[1].count).toBe(12);
    expect(total).toBe(10);
  });

  it('appends Unassigned last, with its own metrics and value', async () => {
    const { service } = makeService();

    const { rows } = await service.summary(query());

    expect(rows.at(-1)).toMatchObject({
      ownerId: null,
      ownerName: 'Unassigned',
      count: 2,
      newCount: 2,
      convertedCount: 1,
      leadValue: '500',
    });
  });

  it('omits the Unassigned bucket when every lead has an owner', async () => {
    const { service } = makeService({ unassigned: 0 });

    const { rows } = await service.summary(query());

    expect(rows.some((row) => row.ownerId === null)).toBe(false);
  });

  it('ranks by lead count, then by name, and calls an unnamed owner Unknown', async () => {
    const { service } = makeService({
      owners: [group(B, 5), group(A, 5)],
      names: [{ id: A, name: 'Ansar' }],
      unassigned: 0,
    });

    const { rows } = await service.summary(query());

    // Equal counts fall back to the name; B has no user row, so it reads Unknown.
    expect(rows.map((row) => row.ownerName)).toEqual(['Ansar', 'Unknown']);
  });

  it('keeps archived leads out of every bucket, through the shared lead scope', async () => {
    const { service, groupBy, count } = makeService();

    await service.summary(query());

    expect(
      [...wheres(groupBy), ...wheres(count)].every((json) =>
        json.includes('"deletedAt":null'),
      ),
    ).toBe(true);
  });
});

describe('LeadsByOwnershipReportService — the shared filters', () => {
  it('matches a team through the assignee’s own team', async () => {
    const { service, count } = makeService();

    await service.summary(query({ team: ['Alpha', 'Beta'] }));

    expect(wheres(count)[0]).toContain('"team":{"in":["Alpha","Beta"]}');
  });

  it('threads source and agent into the same scoped query', async () => {
    const { service, count } = makeService();

    await service.summary(query({ source: ['Walk-in'], agent: ['u-1'] }));

    const json = wheres(count)[0];
    expect(json).toContain('"source":{"in":["Walk-in"]}');
    expect(json).toContain('"userId":{"in":["u-1"]}');
  });

  it('reads the period off createdAt, as a half-open window', async () => {
    const { service, count } = makeService();

    await service.summary(
      query({
        from: '2026-09-01T00:00:00.000Z',
        to: '2026-10-01T00:00:00.000Z',
      }),
    );

    expect(wheres(count)[0]).toContain(
      '"createdAt":{"gte":"2026-09-01T00:00:00.000Z","lt":"2026-10-01T00:00:00.000Z"}',
    );
  });

  it('returns an empty summary when no lead matches at all', async () => {
    const { service } = makeService({ owners: [], unassigned: 0, total: 0 });

    await expect(service.summary(query())).resolves.toEqual({
      rows: [],
      total: 0,
      teams: [],
    });
  });

  it('pages the detailed view newest first, counting the same query it pages', async () => {
    const { service, findMany, count } = makeService();

    const detailed = await service.listDetailed(query({ page: 2, size: 25 }));

    const [page] = findMany.mock.calls[0] as [
      { where: unknown; orderBy: unknown; skip: number; take: number },
    ];
    const [tally] = count.mock.calls[0] as [{ where: unknown }];
    expect(page.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
    expect(page.skip).toBe(25);
    expect(page.take).toBe(25);
    expect(tally.where).toBe(page.where);
    expect(detailed.total).toBe(10);
  });
});

describe('LeadsByOwnershipReportService.summary — a sales agent', () => {
  it('gets one row, their own scoped set, without naming a co-owner', async () => {
    const { service, groupBy } = makeService({ role: UserRole.SALES_AGENT });

    const { rows, total } = await service.summary(query());

    expect(groupBy).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ownerId: AGENT_ID,
      ownerName: 'Agent Zero',
      count: 10,
      convertedCount: 3,
    });
    expect(total).toBe(10);
  });

  it('gets no row at all when nothing in the period is theirs', async () => {
    const { service } = makeService({ role: UserRole.SALES_AGENT, total: 0 });

    await expect(service.summary(query())).resolves.toEqual({
      rows: [],
      total: 0,
      teams: [],
    });
  });

  it('measures their target from their own WON leads against their monthly goal, with no team subtotals', async () => {
    const { service } = makeService({
      role: UserRole.SALES_AGENT,
      agentGoal: dec('8000'),
    });

    const { rows, teams } = await service.summary(query());

    // 4000 of WON value against an 8000 goal.
    expect(rows[0].targetAchievement).toBe(50);
    expect(teams).toEqual([]);
  });
});

/*
  Orders, target achievement and team subtotals (2026-10-17 sprint). Orders counts the report's
  leads that have a Logistics order; the target is WON value against the owner's monthly goal;
  a team's subtotal adds up its owners' rows and measures them against its members' goals.
*/
describe('LeadsByOwnershipReportService.summary — orders, targets and teams', () => {
  const owners = [
    {
      id: A,
      name: 'Ansar',
      team: 'Alpha',
      monthlyGoalAmount: dec('3000'),
    },
    { id: B, name: 'Beth', team: null, monthlyGoalAmount: dec('0') },
  ];
  const values = [
    { userId: A, lead: { actualAmount: dec('1500.50'), status: 'WON' } },
    { userId: A, lead: { actualAmount: dec('700'), status: 'New' } },
    { userId: B, lead: { actualAmount: dec('2000'), status: 'WON' } },
  ];

  it('counts each owner’s leads that have a Logistics order, the Unassigned bucket’s too', async () => {
    const { service, groupBy } = makeService({
      unassignedMetrics: counts({ ordersCount: 1 }),
    });

    const { rows } = await service.summary(query());

    expect(
      wheres(groupBy).some((json) =>
        json.includes('"logisticsOrder":{"isNot":null}'),
      ),
    ).toBe(true);
    expect(rows.map((row) => [row.ownerName, row.ordersCount])).toEqual([
      ['Ansar', 4],
      ['Beth', 0],
      ['Unassigned', 1],
    ]);
  });

  it('gives an owner with a goal their WON value as a percentage of it, and no target to a zero goal, a missing one or Unassigned', async () => {
    const { service } = makeService({ names: owners, values });

    const { rows } = await service.summary(query());

    // 1500.50 of WON value (the 700 New lead is not converted) against 3000, to 2 places.
    expect(rows[0]).toMatchObject({
      ownerName: 'Ansar',
      targetAchievement: 50.02,
    });
    expect(rows[1]).toMatchObject({
      ownerName: 'Beth',
      targetAchievement: null,
    });
    expect(rows[2]).toMatchObject({
      ownerName: 'Unassigned',
      targetAchievement: null,
    });
    // The lead value still counts every lead, converted or not.
    expect(rows[0].leadValue).toBe('2200.5');
  });

  const alpha: TeamLeads = {
    count: 6,
    metrics: counts({ convertedCount: 2, ordersCount: 3, newCount: 1 }),
    value: dec('2200.50'),
    won: dec('1500.50'),
  };
  const noTeam: TeamLeads = {
    count: 5,
    metrics: counts({ convertedCount: 1 }),
    value: dec('2000'),
    won: dec('2000'),
  };

  it('subtotals per team — no-team owners last, Unassigned left out — against each team’s members’ goals', async () => {
    const { service, userGroupBy } = makeService({
      names: owners,
      values,
      teamGoals: [{ team: 'Alpha', _sum: { monthlyGoalAmount: dec('6000') } }],
      teamLeads: { Alpha: alpha, null: noTeam },
    });

    const { teams } = await service.summary(query());

    expect(userGroupBy).toHaveBeenCalledWith({
      by: ['team'],
      where: { team: { in: ['Alpha'] }, deletedAt: null, isActive: true },
      _sum: { monthlyGoalAmount: true },
    });
    expect(teams).toEqual([
      expect.objectContaining({
        team: 'Alpha',
        owners: 1,
        count: 6,
        newCount: 1,
        convertedCount: 2,
        ordersCount: 3,
        leadValue: '2200.5',
        // 1500.50 of WON value against the team's 6000.
        targetAchievement: 25.01,
      }),
      expect.objectContaining({
        team: null,
        owners: 1,
        count: 5,
        convertedCount: 1,
        targetAchievement: null,
      }),
    ]);
    expect(teams[0].conversionRatio).toBeCloseTo((2 / 6) * 100, 10);
  });

  /*
    The double-count fix (M1): two members of Alpha share a lead, so their rows hold 7 + 4 = 11
    leads while Alpha has 10. The team is read over its own leads, scoped like everything else,
    and its WON value — the target's numerator — is the team's, not the two owners' sum.
  */
  it('counts a lead two members of one team share once for the team, not once per member', async () => {
    const C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const { service, count, aggregate } = makeService({
      owners: [group(A, 7), group(C, 4)],
      names: [
        { id: A, name: 'Ansar', team: 'Alpha', monthlyGoalAmount: dec('3000') },
        { id: C, name: 'Cyra', team: 'Alpha', monthlyGoalAmount: dec('1000') },
      ],
      values: [
        // The shared WON lead appears once per owner in the assignment rows.
        { userId: A, lead: { actualAmount: dec('1000'), status: 'WON' } },
        { userId: C, lead: { actualAmount: dec('1000'), status: 'WON' } },
      ],
      teamGoals: [{ team: 'Alpha', _sum: { monthlyGoalAmount: dec('4000') } }],
      teamLeads: {
        Alpha: {
          count: 10,
          metrics: counts({ convertedCount: 1 }),
          value: dec('1000'),
          won: dec('1000'),
        },
      },
    });

    const { rows, teams } = await service.summary(query());

    expect(rows.slice(0, 2).map((row) => [row.ownerName, row.count])).toEqual([
      ['Ansar', 7],
      ['Cyra', 4],
    ]);
    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({
      team: 'Alpha',
      owners: 2,
      count: 10,
      convertedCount: 1,
      leadValue: '1000',
      // 1000 once against 4000, not the owners' 2000.
      targetAchievement: 25,
    });
    const teamWhere = { assignments: { some: { user: { team: 'Alpha' } } } };
    for (const mock of [count, aggregate]) {
      expect(
        wheres(mock).some((json) => json.includes(JSON.stringify(teamWhere))),
      ).toBe(true);
    }
  });
});

/*
  B1-3a (DDRA-03 / ROUTES-B-02): a lead in a manager's team can be co-assigned to someone on
  another team, which puts that person — and their team's subtotal — into the manager's summary.
  The counts are the manager's own scope; the target percentages would reveal that person's and
  that team's goals. They are shown only inside the manager's own target set (`targetMembersWhere`).
*/
describe('LeadsByOwnershipReportService.summary — goal-derived figures by role', () => {
  const names = [
    { id: A, name: 'Ansar', team: 'Alpha', monthlyGoalAmount: dec('3000') },
    { id: B, name: 'Beth', team: 'Beta', monthlyGoalAmount: dec('4000') },
  ];
  const values = [
    { userId: A, lead: { actualAmount: dec('1500.50'), status: 'WON' } },
    { userId: A, lead: { actualAmount: dec('700'), status: 'New' } },
    { userId: B, lead: { actualAmount: dec('2000'), status: 'WON' } },
  ];
  const teamGoals = [
    { team: 'Alpha', _sum: { monthlyGoalAmount: dec('6000') } },
    { team: 'Beta', _sum: { monthlyGoalAmount: dec('8000') } },
  ];
  const teamLeads = {
    Alpha: {
      count: 6,
      metrics: counts({ convertedCount: 2 }),
      value: dec('2200.50'),
      won: dec('1500.50'),
    },
    Beta: {
      count: 5,
      metrics: counts({ convertedCount: 1 }),
      value: dec('2000'),
      won: dec('2000'),
    },
  };
  const visibilityWhere = (mock: jest.Mock): unknown =>
    (mock.mock.calls as [{ where: { AND?: unknown } }][]).find(
      ([args]) => args.where.AND !== undefined,
    )?.[0].where;

  it('shows a sales manager another team’s co-assignee and subtotal with their counts, but no target', async () => {
    const { service, userGroupBy, userFindMany } = makeService({
      role: UserRole.SALES_MANAGER,
      team: 'Alpha',
      names,
      values,
      teamGoals,
      teamLeads,
      visible: [A],
    });

    const { rows, teams } = await service.summary(query());

    expect(rows[0]).toMatchObject({
      ownerName: 'Ansar',
      targetAchievement: 50.02,
    });
    expect(rows[1]).toMatchObject({
      ownerName: 'Beth',
      count: 5,
      leadValue: '2000',
      targetAchievement: null,
    });
    expect(teams).toEqual([
      expect.objectContaining({
        team: 'Alpha',
        count: 6,
        targetAchievement: 25.01,
      }),
      expect.objectContaining({
        team: 'Beta',
        count: 5,
        targetAchievement: null,
      }),
    ]);
    // Only the manager's own team's goals are read at all.
    expect(userGroupBy).toHaveBeenCalledWith({
      by: ['team'],
      where: { team: { in: ['Alpha'] }, deletedAt: null, isActive: true },
      _sum: { monthlyGoalAmount: true },
    });
    expect(visibilityWhere(userFindMany)).toEqual({
      AND: [
        { deletedAt: null, isActive: true, team: 'Alpha' },
        { id: { in: [A, B] } },
      ],
    });
  });

  it.each([UserRole.CUSTOMER_SERVICE_AGENT, UserRole.MARKETING_ANALYST])(
    'leaves %s unchanged — every target, no visibility query (ADR-0030 §2.2 pending)',
    async (role) => {
      const { service, userGroupBy, userFindMany } = makeService({
        role,
        names,
        values,
        teamGoals,
        teamLeads,
        visible: [],
      });

      const { rows, teams } = await service.summary(query());

      expect(rows[1]).toMatchObject({
        ownerName: 'Beth',
        targetAchievement: 50,
      });
      expect(teams[1]).toMatchObject({ team: 'Beta', targetAchievement: 25 });
      expect(userGroupBy).toHaveBeenCalledWith({
        by: ['team'],
        where: {
          team: { in: ['Alpha', 'Beta'] },
          deletedAt: null,
          isActive: true,
        },
        _sum: { monthlyGoalAmount: true },
      });
      expect(visibilityWhere(userFindMany)).toBeUndefined();
    },
  );
});

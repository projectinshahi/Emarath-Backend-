import { Controller, ForbiddenException, Get, Post } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  CallDirection,
  CallOutcome,
  UserRole,
} from '../generated/prisma/client';
import type { CurrentUser } from '../auth/current-user';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { leadScopeWhere } from '../leads/lead-scope';
import { activityScopeWhere } from '../activities/activity-scope';
import { logisticsOrderScopeWhere } from '../logistics/logistics-roles';
import { targetMembersWhere } from '../dashboard/team-revenue.service';
import { withPipelineAccess } from '../pipelines/pipeline-access';
import { CallLogService } from '../calls/call-log.service';
import { AuditLogService } from '../audit/audit-log.service';
import type { PrismaService } from '../prisma/prisma.service';
import { effectivePermissions } from './effective-permissions';
import { grantProblem } from './permission-catalogue';
import type { PermissionGuardMode } from './permissions.guard';
import { RequirePermission, SelfService } from './require-permission.decorator';

/**
 * R1, MIS read-only (owner decisions R1-D1…D8, A1, R1-Q1/Q2, 2026-11-07). The route-by-route
 * outcome is the route-admission table; these specs pin the rules behind it.
 */

const mis = (over: Partial<CurrentUser> = {}): CurrentUser => ({
  id: 'mis-1',
  role: UserRole.MIS,
  team: null,
  permissions: effectivePermissions({ role: UserRole.MIS }),
  ...over,
});
const userOf = (role: UserRole): CurrentUser => ({
  id: `u-${role}`,
  role,
  team: 'Sales',
  permissions: effectivePermissions({ role }),
});

@Controller('r1-probe')
class Probe {
  @RequirePermission('leads', 'view')
  @Get('read')
  read() {}

  @RequirePermission('leads', 'export')
  @Get('export')
  exportLeads() {}

  @RequirePermission('leads', 'edit')
  @Get('edit-form')
  editForm() {}

  @RequirePermission('system-settings', 'view')
  @Get('settings')
  settings() {}

  @RequirePermission('leads', 'view')
  @Post('pin')
  pin() {}

  @RequirePermission('leads', 'view')
  @Get('listed')
  @Roles(UserRole.SUPERADMIN, UserRole.MIS)
  listed() {}

  @RequirePermission('dispatch', 'view')
  @Get('not-listed')
  @Roles(UserRole.SUPERADMIN, UserRole.LOGISTICS_MANAGER)
  notListed() {}

  @SelfService()
  @Post('own-preference')
  ownPreference() {}

  @Get('undeclared')
  undeclared() {}
}

type Handler = Exclude<keyof Probe, 'constructor'>;

function passes(
  handler: Handler,
  user: CurrentUser,
  mode: PermissionGuardMode,
  method: string,
): boolean {
  const guard = new RolesGuard(new Reflector(), mode);
  const context = {
    getHandler: () => Probe.prototype[handler],
    getClass: () => Probe,
    switchToHttp: () => ({ getRequest: () => ({ user, method }) }),
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context);
  } catch (error) {
    if (error instanceof ForbiddenException) return false;
    throw error;
  }
}

describe('RolesGuard and MIS (R1, A1)', () => {
  const routes: [Handler, string][] = [
    ['read', 'GET'],
    ['exportLeads', 'GET'],
    ['editForm', 'GET'],
    ['settings', 'GET'],
    ['pin', 'POST'],
    ['listed', 'GET'],
    ['notListed', 'GET'],
    ['ownPreference', 'POST'],
    ['undeclared', 'GET'],
  ];

  it.each(routes)(
    'refuses MIS on %s while the coordinated mode is shadow (A1)',
    (handler, method) => {
      expect(passes(handler, mis(), 'shadow', method)).toBe(false);
    },
  );

  it('admits MIS, when enforcing, to reads it holds, listed routes and its own preferences only', () => {
    const enforce = (handler: Handler, method: string) =>
      passes(handler, mis(), 'enforce', method);
    expect(enforce('read', 'GET')).toBe(true);
    expect(enforce('read', 'HEAD')).toBe(true);
    expect(enforce('exportLeads', 'GET')).toBe(true);
    expect(enforce('listed', 'GET')).toBe(true);
    expect(enforce('ownPreference', 'POST')).toBe(true);
    // A declared action other than View/Export, even on a GET.
    expect(enforce('editForm', 'GET')).toBe(false);
    // A module MIS holds nothing on.
    expect(enforce('settings', 'GET')).toBe(false);
    // A write, even one declared as View.
    expect(enforce('pin', 'POST')).toBe(false);
    // A list that does not name MIS stays closed to it (ADR-0102 decision 4).
    expect(enforce('notListed', 'GET')).toBe(false);
    // Fail closed: no declaration, no MIS.
    expect(enforce('undeclared', 'GET')).toBe(false);
  });

  it('refuses a GET whose permission MIS does not hold, even when enforcing', () => {
    const withoutLeads = mis({ permissions: {} });
    expect(passes('read', withoutLeads, 'enforce', 'GET')).toBe(false);
  });

  it.each(Object.values(UserRole).filter((role) => role !== UserRole.MIS))(
    'decides %s the same way in both modes',
    (role) => {
      for (const [handler, method] of routes) {
        expect([
          handler,
          passes(handler, userOf(role), 'enforce', method),
        ]).toEqual([handler, passes(handler, userOf(role), 'shadow', method)]);
      }
    },
  );
});

describe('MIS data scope (R1-D1, R1-Q1)', () => {
  const restricted = mis({ deniedPipelines: ['VIP'] });

  it('reads every lead in the pipelines open to it, archived ones only on request', () => {
    expect(leadScopeWhere(mis())).toEqual({ deletedAt: null });
    expect(leadScopeWhere(restricted)).toEqual({
      deletedAt: null,
      pipeline: { notIn: ['VIP'] },
    });
    expect(leadScopeWhere(restricted, true)).toEqual({
      deletedAt: { not: null },
      pipeline: { notIn: ['VIP'] },
    });
  });

  it('reads the activities of the leads it can see', () => {
    expect(activityScopeWhere(restricted)).toEqual({
      deletedAt: null,
      lead: leadScopeWhere(restricted),
    });
  });

  it('reads the orders whose lead it can see: a restricted or archived lead hides its order', () => {
    expect(logisticsOrderScopeWhere(restricted)).toEqual({
      lead: leadScopeWhere(restricted),
    });
  });

  it('counts every active member in team figures, like the admin', () => {
    expect(targetMembersWhere(mis())).toEqual({
      deletedAt: null,
      isActive: true,
    });
  });

  it('is bound by pipeline restrictions: they are looked up for MIS', async () => {
    const findMany = jest.fn().mockResolvedValue([{ name: 'VIP' }]);
    const client = { pipeline: { findMany } } as never;
    const user = { id: 'mis-1', role: UserRole.MIS, team: null };
    await expect(withPipelineAccess(client, user)).resolves.toEqual({
      ...user,
      deniedPipelines: ['VIP'],
    });
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe('CAT-1: export without View, Import/Export only', () => {
  it('stores an export-only Import/Export grant', () => {
    expect(
      grantProblem({
        module: 'data-import-export',
        actions: ['export'],
        scope: 'ALL',
      }),
    ).toBeNull();
  });

  it('still refuses import without View, and export without View anywhere else', () => {
    expect(
      grantProblem({
        module: 'data-import-export',
        actions: ['create'],
        scope: 'ALL',
      }),
    ).toMatch(/without View/);
    expect(
      grantProblem({ module: 'leads', actions: ['export'], scope: 'ALL' }),
    ).toMatch(/without View/);
  });
});

describe('PBX recordings never reach MIS (R1-D7)', () => {
  const call = {
    id: '44444444-4444-4444-4444-444444444444',
    leadId: '11111111-1111-1111-1111-111111111111',
    phone: '+971500000000',
    startedAt: new Date('2026-07-27T10:00:00.000Z'),
    duration: 60,
    outcome: CallOutcome.ANSWERED,
    direction: CallDirection.OUTBOUND,
    leadNotes: null,
    callNotes: null,
    audioUrl: 'https://pbx.example.test/recordings/r1.wav',
    flagged: false,
    lead: {
      name: 'Acme',
      status: 'New',
      source: 'Website',
      pipeline: 'Lead Pipeline',
      assignments: [],
      tags: [],
    },
  };
  const service = (role: UserRole) =>
    new CallLogService(
      {
        $transaction: jest.fn(() => Promise.resolve([[call], 1])),
        call: { findMany: jest.fn(), count: jest.fn() },
        activity: { groupBy: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      {
        resolve: jest.fn().mockResolvedValue({ id: 'u', role, team: null }),
      },
    );
  const query = {
    from: '2026-07-27T00:00:00.000Z',
    to: '2026-07-28T00:00:00.000Z',
    page: 1,
    size: 20,
  } as never;

  it('returns the call metadata to MIS without the recording link', async () => {
    const [row] = (await service(UserRole.MIS).getLog(query)).rows;
    expect(row.audioUrl).toBeNull();
    expect(row.phone).toBe('+971500000000');
    expect(JSON.stringify(row)).not.toContain('pbx.example.test');
  });

  it('still returns the recording to the roles that have it today', async () => {
    const [row] = (await service(UserRole.SUPERADMIN).getLog(query)).rows;
    expect(row.audioUrl).toBe('https://pbx.example.test/recordings/r1.wav');
  });
});

describe('Audit Log for MIS (D8)', () => {
  const HIDDEN_LEAD = '99999999-9999-4999-8999-999999999999';
  function makeService() {
    const findMany = jest
      .fn<Promise<unknown[]>, [{ where: object }]>()
      .mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const leadFindMany = jest.fn().mockResolvedValue([{ id: HIDDEN_LEAD }]);
    const prisma = {
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
      auditEvent: { findMany, count },
      lead: { findMany: leadFindMany },
    } as unknown as PrismaService;
    return { service: new AuditLogService(prisma), findMany, leadFindMany };
  }
  const query = { page: 1, size: 25 } as never;

  it('hides events of leads in a pipeline closed to MIS, and keeps every event tied to no lead', async () => {
    const { service, findMany, leadFindMany } = makeService();
    await service.list(query, mis({ deniedPipelines: ['VIP'] }));
    expect(leadFindMany).toHaveBeenCalledWith({
      where: { pipeline: { in: ['VIP'] } },
      select: { id: true },
    });
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      OR: [{ leadId: null }, { leadId: { notIn: [HIDDEN_LEAD] } }],
    });
  });

  it('reads nothing extra and hides nothing when no pipeline is closed to MIS', async () => {
    const { service, findMany, leadFindMany } = makeService();
    await service.list(query, mis());
    expect(leadFindMany).not.toHaveBeenCalled();
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('OR');
  });

  it('never filters the admin’s log', async () => {
    const { service, findMany, leadFindMany } = makeService();
    await service.list(query, {
      ...userOf(UserRole.SUPERADMIN),
      deniedPipelines: ['VIP'],
    });
    expect(leadFindMany).not.toHaveBeenCalled();
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('OR');
  });
});

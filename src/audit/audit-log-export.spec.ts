import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { UserRole } from '../generated/prisma/client';
import type { CurrentUser } from '../auth/current-user';
import { ROLES_KEY } from '../auth/roles.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { effectivePermissions } from '../permissions/effective-permissions';
import { TARGET_ROLE_PERMISSIONS } from '../permissions/target-role-permissions';
import {
  REQUIRED_PERMISSION_KEY,
  type RequiredPermission,
} from '../permissions/require-permission.decorator';
import { AuditLogController } from './audit-log.controller';
import { AuditLogService, HIDDEN } from './audit-log.service';
import { AuditLogFiltersDto, ListAuditLogDto } from './dto/audit-log.dto';

const USER = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const LEAD = '44444444-4444-4444-8444-444444444444';
const ADMIN_VIEWER: CurrentUser = {
  id: ADMIN,
  role: UserRole.SUPERADMIN,
  team: null,
  permissions: {},
};

let serial = 0;
const event = (over: Record<string, unknown> = {}) => ({
  id: `event-${String(++serial).padStart(6, '0')}`,
  entityType: 'USER',
  entityId: USER,
  leadId: null,
  action: 'UPDATED',
  actorType: 'USER',
  actorId: ADMIN,
  source: 'users.update',
  before: null,
  after: null,
  metadata: null,
  createdAt: new Date('2026-11-01T08:00:00.000Z'),
  actor: { name: 'ZZ Admin' },
  ...over,
});
type Row = ReturnType<typeof event>;

/** A table that answers each read with the next batch. */
function makeService(batches: Row[][]) {
  const findMany = jest.fn();
  for (const batch of batches) findMany.mockResolvedValueOnce(batch);
  findMany.mockResolvedValue([]);
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const prisma = {
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    auditEvent: { findMany, count: jest.fn().mockResolvedValue(0) },
    user: {
      findMany: jest.fn().mockResolvedValue([{ id: USER, name: 'ZZ Agent' }]),
    },
    lead: { findMany: jest.fn().mockResolvedValue([]) },
    role: none,
    pipeline: none,
    integration: none,
    document: none,
    logisticsOrder: none,
    stage: none,
    leadForm: none,
    leadCustomField: none,
    leadSource: none,
    assignmentRule: none,
    tag: none,
    category: none,
    messageTemplate: none,
  } as unknown as PrismaService;
  return { service: new AuditLogService(prisma), findMany, prisma };
}

function makeResponse() {
  const chunks: string[] = [];
  const res = {
    status: jest.fn(),
    setHeader: jest.fn(),
    write: jest.fn((chunk: string) => chunks.push(chunk)),
    end: jest.fn(),
    destroy: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.setHeader.mockReturnValue(res);
  return {
    res: res as unknown as Response,
    mock: res,
    file: () => chunks.join(''),
  };
}

const filters = (over: Partial<AuditLogFiltersDto> = {}) =>
  Object.assign(new AuditLogFiltersDto(), over);

const whereOf = (findMany: jest.Mock, call = 0) =>
  (findMany.mock.calls[call] as [{ where: unknown }])[0].where;

describe('AuditLogService.exportCsv (spec §8.4)', () => {
  it('streams a BOM, the header and one redacted line per event, and returns the count', async () => {
    const { service } = makeService([
      [
        event({
          action: 'PASSWORD_CHANGED',
          before: { passwordHash: '$2b$10$abcdefghijklmnopqrstuv' },
          after: { email: 'someone@example.com', note: 'call x@y.com' },
          metadata: { ip: '10.0.0.1' },
        }),
      ],
    ]);
    const { res, mock, file } = makeResponse();

    await expect(service.exportCsv(filters(), ADMIN_VIEWER, res)).resolves.toBe(
      1,
    );

    const lines = file().split('\r\n');
    expect(lines[0]).toBe(
      '﻿Time (UTC),User,Action,Record type,Record,Record ID,Source,Before,After,Details',
    );
    expect(lines[1]).toContain(
      '2026-11-01T08:00:00.000Z,ZZ Admin,PASSWORD_CHANGED,USER,ZZ Agent',
    );
    expect(file()).not.toContain('someone@example.com');
    expect(file()).not.toContain('x@y.com');
    expect(file()).not.toContain('$2b$10$');
    expect(file()).toContain(HIDDEN);
    expect(mock.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/csv; charset=utf-8',
    );
    expect(mock.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      expect.stringMatching(
        /^attachment; filename="audit-log-\d{8}-\d{6}\.csv"$/,
      ),
    );
    expect(mock.end).toHaveBeenCalledTimes(1);
  });

  it('reads exactly what the listing reads for the same filters', async () => {
    const values = {
      entityType: 'ROLE',
      entityId: USER,
      actorId: ADMIN,
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-02T00:00:00.000Z',
    };
    const exporting = makeService([[]]);
    await exporting.service.exportCsv(
      filters(values),
      ADMIN_VIEWER,
      makeResponse().res,
    );
    const listing = makeService([[]]);
    await listing.service.list(
      Object.assign(new ListAuditLogDto(), values),
      ADMIN_VIEWER,
    );

    expect(whereOf(exporting.findMany)).toEqual(whereOf(listing.findMany));
  });

  it('hides from MIS the events the listing hides (D8), through the same rule', async () => {
    const mis: CurrentUser = {
      id: USER,
      role: UserRole.MIS,
      team: null,
      permissions: {},
      deniedPipelines: ['Complaints'],
    };
    const { service, findMany, prisma } = makeService([[]]);
    (prisma.lead.findMany as jest.Mock).mockResolvedValue([{ id: LEAD }]);

    await service.exportCsv(filters(), mis, makeResponse().res);

    expect(whereOf(findMany)).toEqual({
      OR: [{ leadId: null }, { leadId: { notIn: [LEAD] } }],
    });
  });

  it('refuses a record without its type and a reversed window, before reading or writing', async () => {
    for (const bad of [
      filters({ entityId: USER }),
      filters({
        from: '2026-10-02T00:00:00.000Z',
        to: '2026-10-01T00:00:00.000Z',
      }),
    ]) {
      const { service, findMany } = makeService([]);
      const { res, mock } = makeResponse();
      await expect(
        service.exportCsv(bad, ADMIN_VIEWER, res),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findMany).not.toHaveBeenCalled();
      expect(mock.status).not.toHaveBeenCalled();
      expect(mock.write).not.toHaveBeenCalled();
    }
  });

  it('pages by keyset after the last row, never by offset, so no event repeats', async () => {
    const first = Array.from({ length: 1000 }, () => event());
    const last = first[first.length - 1];
    const { service, findMany } = makeService([first, [event()]]);

    await expect(
      service.exportCsv(
        filters({ entityType: 'USER' }),
        ADMIN_VIEWER,
        makeResponse().res,
      ),
    ).resolves.toBe(1001);

    expect(findMany).toHaveBeenCalledTimes(2);
    const second = findMany.mock.calls[1] as [Record<string, unknown>];
    expect(second[0].skip).toBeUndefined();
    expect(second[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(second[0].where).toEqual({
      AND: [
        { entityType: 'USER' },
        {
          OR: [
            { createdAt: { lt: last.createdAt } },
            { createdAt: last.createdAt, id: { lt: last.id } },
          ],
        },
      ],
    });
  });

  it('stops at 100,000 rows', async () => {
    const batch = Array.from({ length: 1000 }, () => event());
    const { service, findMany } = makeService([]);
    findMany.mockResolvedValue(batch);

    await expect(
      service.exportCsv(filters(), ADMIN_VIEWER, makeResponse().res),
    ).resolves.toBe(100_000);
    expect(findMany).toHaveBeenCalledTimes(100);
  });

  it('aborts the download when a later batch fails, instead of ending a truncated file', async () => {
    const { service, findMany } = makeService([
      Array.from({ length: 1000 }, () => event()),
    ]);
    findMany.mockRejectedValueOnce(new Error('connection lost'));
    const { res, mock } = makeResponse();

    await expect(
      service.exportCsv(filters(), ADMIN_VIEWER, res),
    ).rejects.toThrow('connection lost');
    expect(mock.destroy).toHaveBeenCalled();
    expect(mock.end).not.toHaveBeenCalled();
  });
});

describe('AuditLogController.export (spec §8.4)', () => {
  const reflector = new Reflector();
  // Read as a property, not a method: only its metadata is needed.
  const handler = Object.getOwnPropertyDescriptor(
    AuditLogController.prototype,
    'export',
  )!.value as (...args: never[]) => unknown;

  it('is the Super Admin only: MIS is left out whatever the mode (AUD-M open)', () => {
    expect(
      reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
        handler,
        AuditLogController,
      ]),
    ).toEqual([UserRole.SUPERADMIN]);
  });

  it("declares the listing's permission and is recorded as an export", () => {
    expect(
      reflector.getAllAndOverride<RequiredPermission>(REQUIRED_PERMISSION_KEY, [
        handler,
        AuditLogController,
      ]),
    ).toEqual({ module: 'audit-logs', action: 'view' });
    expect(Reflect.getMetadata('audit:export-source', handler)).toBe(
      'audit.log.export',
    );
  });

  // AUD-EXP-COMPAT: `view` stands in for `export` only while no Admin grant holds Export, so it
  // admits nobody `export` would refuse. Once one does, this fails: declare `export` on the route.
  it('declares View only while no Admin grant holds Export (AUD-EXP-COMPAT)', () => {
    const today = effectivePermissions({ role: UserRole.SUPERADMIN })[
      'audit-logs'
    ];
    const target = TARGET_ROLE_PERMISSIONS[UserRole.SUPERADMIN].find(
      (grant) => grant.module === 'audit-logs',
    );
    expect(today?.actions).toContain('view');
    expect(today?.actions).not.toContain('export');
    expect(target?.actions).not.toContain('export');
  });
});

import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Response } from 'express';
import { UserRole } from '../generated/prisma/client';
import { ROLES_KEY } from '../auth/roles.decorator';
import { DEFAULT_ROLE_PERMISSIONS } from '../permissions/default-role-permissions';
import {
  effectivePermissions,
  grantToRow,
} from '../permissions/effective-permissions';
import { PERMISSION_CATALOGUE } from '../permissions/permission-catalogue';
import { PERMISSION_GUARD_ENFORCEMENT } from '../permissions/permissions.guard';
import {
  REQUIRED_PERMISSION_KEY,
  type RequiredPermission,
} from '../permissions/require-permission.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { AccessReviewController } from './access-review.controller';
import {
  ACCESS_REVIEW_COLUMNS,
  AccessReviewService,
  MAX_REVIEW_MEMBERS,
  memberAccess,
  memberCsvRows,
  permissionSource,
  roleAccess,
  roleCsvRows,
} from './access-review.service';
import {
  AccessReviewFiltersDto,
  AUTHORITATIVE_ACCESS_CONTROL,
  ListAccessReviewDto,
} from './dto/access-review.dto';

const ROLE_ID = '55555555-5555-4555-8555-555555555555';
const T0 = new Date('2026-11-01T08:00:00.000Z');

const rows = (role: UserRole) =>
  (DEFAULT_ROLE_PERMISSIONS[role] ?? []).map(grantToRow);

const roleRow = (over: Record<string, unknown> = {}) => ({
  id: ROLE_ID,
  name: 'Sales Agent',
  systemKey: 'SALES_AGENT' as string | null,
  baseRole: UserRole.SALES_AGENT as UserRole,
  deletedAt: null as Date | null,
  permissions: rows(UserRole.SALES_AGENT),
  ...over,
});

const restriction = (over: Record<string, unknown> = {}) => ({
  module: 'leads',
  denyView: false,
  denyCreate: false,
  denyEdit: false,
  denyDelete: false,
  denyApprove: false,
  denyExport: true,
  maxScope: null,
  ...over,
});

let serial = 0;
const member = (over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
  name: 'ZZ Agent',
  isActive: true,
  lastLoginAt: null as Date | null,
  role: UserRole.SALES_AGENT as UserRole,
  createdAt: T0,
  orgRole: roleRow() as ReturnType<typeof roleRow> | null,
  permissionRestrictions: [] as ReturnType<typeof restriction>[],
  ...over,
});
type Member = ReturnType<typeof member>;

const moduleOf = <M extends { module: string }>(
  access: { modules: M[] },
  module: string,
): M => access.modules.find((m) => m.module === module)!;

/** The users table as Prisma would page it: (createdAt, id) order, keyset or offset. */
function makeService(members: Member[], roles = [roleRow()], fail?: number) {
  const sorted = [...members].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  let reads = 0;
  const findMany = jest.fn(
    ({
      where,
      skip,
      take,
    }: {
      where: {
        AND?: [
          unknown,
          { OR: [{ createdAt: { gt: Date } }, { id: { gt: string } }] },
        ];
      };
      skip?: number;
      take: number;
    }) => {
      if (++reads === fail) return Promise.reject(new Error('connection lost'));
      const after = where.AND?.[1].OR;
      const left = after
        ? sorted.filter(
            (m) =>
              m.createdAt > after[0].createdAt.gt ||
              (m.createdAt.getTime() === after[0].createdAt.gt.getTime() &&
                m.id > after[1].id.gt),
          )
        : sorted;
      return Promise.resolve(left.slice(skip ?? 0, (skip ?? 0) + take));
    },
  );
  const prisma = {
    user: {
      findMany,
      count: jest.fn().mockResolvedValue(members.length),
    },
    role: { findMany: jest.fn().mockResolvedValue(roles) },
  } as unknown as PrismaService;
  return { service: new AccessReviewService(prisma), findMany, prisma };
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

/** RFC 4180 lines of the file, BOM and trailing newline removed. */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const body = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted && c === '"' && body[i + 1] === '"') {
      cell += '"';
      i++;
    } else if (c === '"') {
      quoted = !quoted;
    } else if (quoted) {
      cell += c;
    } else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r' && body[i + 1] === '\n') {
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
      i++;
    } else {
      cell += c;
    }
  }
  return out;
}

const filters = (over: Partial<AccessReviewFiltersDto> = {}) =>
  Object.assign(new AccessReviewFiltersDto(), over);

describe('permissionSource', () => {
  const custom = roleRow({
    systemKey: null,
    permissions: [
      grantToRow({ module: 'dashboard', actions: ['view'], scope: 'OWN' }),
    ],
  });
  it.each([
    [
      'no role',
      { role: UserRole.SALES_AGENT, orgRole: null },
      'DEFAULTS_NO_ROLE',
    ],
    [
      'a removed role',
      { role: UserRole.SALES_AGENT, orgRole: { ...custom, deletedAt: T0 } },
      'DEFAULTS_ROLE_REMOVED',
    ],
    [
      'a role of another base role',
      { role: UserRole.SALES_MANAGER, orgRole: custom },
      'DEFAULTS_BASE_ROLE_DIFFERS',
    ],
    [
      'a role with no grants',
      { role: UserRole.SALES_AGENT, orgRole: { ...custom, permissions: [] } },
      'DEFAULTS_NO_GRANTS',
    ],
    [
      'a sound link',
      { role: UserRole.SALES_AGENT, orgRole: custom },
      'ROLE_GRANTS',
    ],
  ])('names the grants effectivePermissions uses: %s', (_, account, source) => {
    expect(permissionSource(account)).toBe(source);
    const stored = { dashboard: { actions: ['view'], scope: 'OWN' } };
    if (source === 'ROLE_GRANTS') {
      expect(effectivePermissions(account)).toEqual(stored);
    } else {
      expect(effectivePermissions(account)).not.toEqual(stored);
      expect(effectivePermissions(account)).toEqual(
        effectivePermissions({ role: account.role }),
      );
    }
  });
});

describe('memberAccess: the four states kept apart', () => {
  it('shows the role configuration, the stored restriction, the calculated result, and a shadow baseline without the restriction', () => {
    const access = memberAccess(
      member({ permissionRestrictions: [restriction()] }),
    );
    const leads = moduleOf(access, 'leads');

    expect(leads.roleConfigured).toEqual({
      actions: ['view', 'create', 'edit', 'export'],
      scope: 'OWN',
    });
    expect(leads.storedRestriction).toEqual({
      deny: ['export'],
      maxScope: null,
    });
    expect(leads.calculatedAfterRestrictions).toEqual({
      actions: ['view', 'create', 'edit'],
      scope: 'OWN',
    });
    // Restrictions are not enforced: the baseline still includes Export.
    expect(leads.shadowBaseline).toEqual(leads.roleConfigured);
    expect(access.shadowBaselineBasis).toContain(
      'a miss is logged, not refused',
    );
  });

  it('describes shadow mode only: the baseline wording and the MIS rule must be revisited when the mode changes', () => {
    expect(PERMISSION_GUARD_ENFORCEMENT).toBe('shadow');
  });

  it('gives an inactive account or an MIS account an empty baseline, but still shows their role', () => {
    const inactive = memberAccess(member({ isActive: false }));
    const mis = memberAccess(
      member({
        role: UserRole.MIS,
        orgRole: roleRow({
          baseRole: UserRole.MIS,
          systemKey: 'MIS',
          permissions: rows(UserRole.MIS),
        }),
      }),
    );
    for (const access of [inactive, mis]) {
      expect(
        access.modules.every((m) => m.shadowBaseline.actions.length === 0),
      ).toBe(true);
      expect(
        access.modules.some((m) => m.roleConfigured.actions.length > 0),
      ).toBe(true);
    }
    expect(inactive.shadowBaselineBasis).toBe(
      'None: the account is inactive, so no request reaches the shadow check',
    );
    expect(mis.shadowBaselineBasis).toContain(
      'the role rules refuse MIS on every route',
    );
  });

  it("marks a removed role and falls back to the base role's defaults, as the resolver does", () => {
    const access = memberAccess(
      member({ orgRole: roleRow({ deletedAt: T0, permissions: [] }) }),
    );
    expect(access.role?.status).toBe('REMOVED');
    expect(access.source).toBe('DEFAULTS_ROLE_REMOVED');
    expect(moduleOf(access, 'leads').roleConfigured.actions).toEqual([
      'view',
      'create',
      'edit',
      'export',
    ]);
  });
});

describe('missing and HOLD permissions', () => {
  it('lists what each module offers but the role lacks, and the open parts of the matrix', () => {
    const admin = roleAccess(
      roleRow({
        name: 'Account Holder',
        systemKey: 'SUPERADMIN',
        baseRole: UserRole.SUPERADMIN,
        permissions: rows(UserRole.SUPERADMIN),
      }),
    );
    expect(moduleOf(admin, 'leads').notGranted).toEqual(['approve']);
    expect(moduleOf(admin, 'leads').openDecisions).toBe('Approve: H (Q6)');
    expect(moduleOf(admin, 'customers').roleConfigured.actions).toEqual([]);
    expect(moduleOf(admin, 'customers').openDecisions).toBe('H (Q10)');
    expect(moduleOf(admin, 'audit-logs').notGranted).toEqual(['export']);

    const agent = roleAccess(roleRow());
    expect(moduleOf(agent, 'leads').openDecisions).toContain('Q11');
    expect(moduleOf(agent, 'documents').openDecisions).toBe(
      'Not in the client matrix',
    );
    expect(moduleOf(agent, 'user-management').openDecisions).toBeNull();

    const manager = roleAccess(
      roleRow({
        systemKey: 'SALES_MANAGER',
        baseRole: UserRole.SALES_MANAGER,
        permissions: rows(UserRole.SALES_MANAGER),
      }),
    );
    expect(
      manager.modules.every((m) =>
        m.openDecisions?.startsWith('Whole role: H (Q1 follow-up)'),
      ),
    ).toBe(true);
  });

  it('shows the GRANT-SRC target for built-in roles and defaults only, never for a custom role', () => {
    const builtIn = roleAccess(roleRow());
    expect(moduleOf(builtIn, 'dispatch').proposed).toEqual({
      actions: ['view'],
      scope: 'OWN',
    });
    expect(moduleOf(builtIn, 'data-import-export').proposed).toEqual({
      actions: [],
      scope: null,
    });
    expect(moduleOf(builtIn, 'leads').proposed).toBeNull();

    const custom = roleAccess(roleRow({ systemKey: null }));
    expect(custom.modules.every((m) => m.proposed === null)).toBe(true);

    const unlinked = memberAccess(member({ orgRole: null }));
    expect(moduleOf(unlinked, 'dispatch').proposed).toEqual({
      actions: ['view'],
      scope: 'OWN',
    });
  });
});

describe('CSV rows', () => {
  it('labels every derived column as configured, stored, calculated or shadow baseline, never as applied', () => {
    const headers = ACCESS_REVIEW_COLUMNS.join(' | ');
    expect(headers).not.toMatch(/applied now|current access|effective/i);
    const derived = ACCESS_REVIEW_COLUMNS.filter(
      (h) => h.includes(':') && /scope|restriction/i.test(h),
    );
    expect(derived).toHaveLength(6);
    for (const header of derived) expect(header).toMatch(/not enforced/i);
    expect(ACCESS_REVIEW_COLUMNS).toEqual(
      expect.arrayContaining([
        'Permission baseline under shadow mode: actions',
        'Authoritative access control',
        'Restrictions enforced',
        'Scope enforced',
        'Permission enforcement',
      ]),
    );
  });

  it('fills every column on every row, and marks restrictions and scopes as not enforced', () => {
    const lines = [
      ...roleCsvRows(roleAccess(roleRow())),
      ...memberCsvRows(
        memberAccess(
          member({
            permissionRestrictions: [
              restriction({ maxScope: 'NONE', module: 'reports' }),
            ],
          }),
        ),
      ),
    ];
    expect(lines).toHaveLength(2 * PERMISSION_CATALOGUE.length);
    const at = (header: (typeof ACCESS_REVIEW_COLUMNS)[number]) =>
      ACCESS_REVIEW_COLUMNS.indexOf(header);
    for (const line of lines) {
      expect(line).toHaveLength(ACCESS_REVIEW_COLUMNS.length);
      expect(line[at('Authoritative access control')]).toBe(
        AUTHORITATIVE_ACCESS_CONTROL,
      );
      expect(line[at('Restrictions enforced')]).toBe('false');
      expect(line[at('Scope enforced')]).toBe('false');
      expect(line[at('Permission enforcement')]).toBe('shadow');
    }
    const role = lines[0];
    expect(role[at('Record')]).toBe('Role');
    expect(role[at('User ID')]).toBe('');
    expect(role[at('Permission baseline under shadow mode: actions')]).toBe('');
    const reports = lines.find(
      (l) => l[at('Record')] === 'User' && l[at('Module')] === 'reports',
    )!;
    expect(reports[at('Role-configured: actions')]).toBe('view, export');
    expect(reports[at('Stored restriction: scope cap (not enforced)')]).toBe(
      'NONE',
    );
    expect(
      reports[at('Calculated after restrictions: actions (NOT ENFORCED)')],
    ).toBe('');
    expect(reports[at('Permission baseline under shadow mode: actions')]).toBe(
      'view, export',
    );
  });
});

describe('AccessReviewService.exportCsv', () => {
  it('streams every member once, in (createdAt, id) order, across batches with tied timestamps', async () => {
    const later = new Date(T0.getTime() + 1000);
    const members = Array.from({ length: 1234 }, (_, i) =>
      member({ createdAt: i % 2 ? T0 : later }),
    );
    const { service, findMany } = makeService(members);
    const { res, mock, file } = makeResponse();

    const written = await service.exportCsv(filters(), res);

    const [header, ...data] = parseCsv(file());
    expect(file().startsWith('\uFEFF')).toBe(true);
    expect(header).toEqual([...ACCESS_REVIEW_COLUMNS]);
    expect(written).toBe(data.length);
    expect(data).toHaveLength((1 + 1234) * PERMISSION_CATALOGUE.length);
    const ids = data.filter((l) => l[0] === 'User').map((l) => l[6]);
    const once = ids.filter((id, i) => i % PERMISSION_CATALOGUE.length === 0);
    expect(new Set(once).size).toBe(1234);
    const expected = [...members]
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : 1),
      )
      .map((m) => m.id);
    expect(once).toEqual(expected);
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(mock.end).toHaveBeenCalledTimes(1);
  });

  it('reads no credential or contact detail', async () => {
    const { service, findMany } = makeService([member()]);
    await service.exportCsv(filters(), makeResponse().res);
    const select = (
      findMany.mock.calls[0] as unknown as [{ select: Record<string, unknown> }]
    )[0].select;
    expect(Object.keys(select).sort()).toEqual([
      'createdAt',
      'id',
      'isActive',
      'lastLoginAt',
      'name',
      'orgRole',
      'permissionRestrictions',
      'role',
    ]);
  });

  it('writes a formula-looking name as text', async () => {
    const { service } = makeService([
      member({ name: '=HYPERLINK("http://x")' }),
    ]);
    const { res, file } = makeResponse();
    await service.exportCsv(filters(), res);
    expect(file()).toContain('"\'=HYPERLINK(""http://x"")"');
  });

  it('writes only the header when there is nothing to review', async () => {
    const { service } = makeService([], []);
    const { res, file } = makeResponse();
    await expect(service.exportCsv(filters(), res)).resolves.toBe(0);
    expect(parseCsv(file())).toEqual([[...ACCESS_REVIEW_COLUMNS]]);
  });

  it('refuses a review over the member cap before writing anything', async () => {
    const { service, prisma } = makeService([]);
    (prisma.user.count as jest.Mock).mockResolvedValue(MAX_REVIEW_MEMBERS + 1);
    const { res, mock } = makeResponse();
    await expect(service.exportCsv(filters(), res)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(mock.write).not.toHaveBeenCalled();
  });

  it('aborts the download when a later batch fails, so no truncated file is saved', async () => {
    const { service } = makeService(
      Array.from({ length: 600 }, () => member()),
      [roleRow()],
      2,
    );
    const { res, mock } = makeResponse();
    await expect(service.exportCsv(filters(), res)).rejects.toThrow(
      'connection lost',
    );
    expect(mock.destroy).toHaveBeenCalledTimes(1);
    expect(mock.end).not.toHaveBeenCalled();
  });

  it('filters members by status and role, and the roles by role', async () => {
    const { service, findMany, prisma } = makeService([]);
    await service.exportCsv(
      filters({ status: 'inactive', roleId: ROLE_ID }),
      makeResponse().res,
    );
    expect(
      (findMany.mock.calls[0] as unknown as [{ where: unknown }])[0].where,
    ).toEqual({
      deletedAt: null,
      isActive: false,
      roleId: ROLE_ID,
    });
    expect(
      (
        (prisma.role.findMany as jest.Mock).mock.calls[0] as [
          { where: unknown },
        ]
      )[0].where,
    ).toEqual({
      deletedAt: null,
      id: ROLE_ID,
    });
  });
});

describe('AccessReviewService.list', () => {
  it('returns a page whose members are exactly the rows the export writes for them', async () => {
    const members = Array.from({ length: 30 }, () => member());
    const { service } = makeService(members);
    const page = await service.list(
      Object.assign(new ListAccessReviewDto(), { page: 2, size: 10 }),
    );
    const { res, file } = makeResponse();
    await service.exportCsv(filters(), res);

    expect(page.members).toMatchObject({ total: 30, page: 2, size: 10 });
    expect(page).toMatchObject({
      restrictionsEnforced: false,
      scopeEnforced: false,
      permissionEnforcement: 'shadow',
      authoritativeAccessControl: AUTHORITATIVE_ACCESS_CONTROL,
    });
    const exported = parseCsv(file()).slice(1);
    const pageLines = page.members.items.flatMap(memberCsvRows);
    const at = 10 * PERMISSION_CATALOGUE.length;
    expect(
      exported.slice(
        PERMISSION_CATALOGUE.length + at,
        PERMISSION_CATALOGUE.length + 2 * at,
      ),
    ).toEqual(pageLines);
    expect(exported.slice(0, PERMISSION_CATALOGUE.length)).toEqual(
      page.roles.flatMap(roleCsvRows),
    );
  });
});

describe('AccessReviewController', () => {
  const reflector = new Reflector();
  const handler = (name: 'list' | 'export') =>
    Object.getOwnPropertyDescriptor(AccessReviewController.prototype, name)!
      .value as (...args: never[]) => unknown;

  it('admits the Admin only, on both routes', () => {
    expect(
      reflector.get<UserRole[]>(ROLES_KEY, AccessReviewController),
    ).toEqual([UserRole.SUPERADMIN]);
  });

  it('declares User and Role Management view while that module offers no Export (ACR-PERM)', () => {
    for (const name of ['list', 'export'] as const) {
      expect(
        reflector.get<RequiredPermission>(
          REQUIRED_PERMISSION_KEY,
          handler(name),
        ),
      ).toEqual({
        module: 'user-management',
        action: 'view',
      });
    }
    const entry = PERMISSION_CATALOGUE.find(
      (e) => e.module === 'user-management',
    )!;
    expect(entry.actions as readonly string[]).not.toContain('export');
  });

  it.each([
    [{ status: 'deleted' }],
    [{ roleId: 'not-a-uuid' }],
    [{ size: '101' }],
    [{ page: '1001' }],
  ])('refuses invalid filters %j', async (query) => {
    expect(
      await validate(plainToInstance(ListAccessReviewDto, query)),
    ).not.toHaveLength(0);
  });
});

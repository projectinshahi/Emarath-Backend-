import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUserService } from '../auth/current-user';
import { RefreshTokenService } from '../auth/refresh-token.service';
import { UserRole } from '../generated/prisma/client';
import { UsersService } from './users.service';
import { ListUsersQueryDto } from './dto/user.dto';

const ACTOR = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const ROLE_ID = '33333333-3333-3333-3333-333333333333';
const FORM_ID = '44444444-4444-4444-4444-444444444444';

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: OTHER,
    name: 'Sales Agent One',
    firstName: 'Sales',
    lastName: 'Agent One',
    email: 'agent1@emarath.com',
    username: 'agent1',
    role: UserRole.SALES_AGENT,
    roleId: ROLE_ID,
    orgRole: { name: 'Sales Agent' },
    jobTitle: 'BDE',
    phone: '971500000000',
    team: 'Sales',
    isActive: true,
    colorCode: null,
    avatarKey: null,
    lastLoginAt: new Date('2026-08-29T07:06:00.000Z'),
    lastSeenAt: new Date('2026-09-01T10:00:00.000Z'),
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    ...overrides,
  };
}

function detailRow(overrides: Record<string, unknown> = {}) {
  return {
    ...userRow(),
    reportingToId: null,
    reportingTo: null,
    leadFormId: FORM_ID,
    pipelines: ['Lead Pipeline'],
    appAccess: false,
    includeInReporting: false,
    autoFollowUpPrompt: false,
    whatsappInboxAccess: 'RESTRICTED',
    monthlyGoalAmount: null,
    modulePermissions: [
      { module: 'LEADS', canView: true, canAdd: true, canEdit: true },
    ],
    ...overrides,
  };
}

/** The live row `findLive` selects. */
function liveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: OTHER,
    role: UserRole.SALES_AGENT,
    roleId: ROLE_ID,
    email: 'agent1@emarath.com',
    name: 'Sales Agent One',
    firstName: 'Sales',
    lastName: 'Agent One',
    avatarKey: null,
    ...overrides,
  };
}

function makeService(actorId = ACTOR) {
  const findMany = jest.fn();
  const findFirst = jest.fn();
  const count = jest.fn();
  const create = jest.fn();
  const update = jest.fn();
  const findUniqueOrThrow = jest.fn();
  const roleFindFirst = jest.fn();
  const roleFindMany = jest.fn();
  const leadFormFindFirst = jest.fn();
  // Pipelines are a managed catalogue now (ADR-0059), so the wizard's grants are checked
  // against the table. The mock answers with whichever requested names actually exist.
  const KNOWN_PIPELINES = new Set([
    'Lead Pipeline',
    'Complaints',
    'LOGISTICS',
    'QC',
  ]);
  const pipelineFindMany = jest.fn(
    (args: { where: { name: { in: string[] } } }) =>
      Promise.resolve(
        args.where.name.in
          .filter((name) => KNOWN_PIPELINES.has(name))
          .map((name) => ({ name })),
      ),
  );
  const permissionDeleteMany = jest.fn();
  const permissionCreateMany = jest.fn();
  const revokeAllForUser = jest.fn().mockResolvedValue(undefined);
  const storagePut = jest.fn().mockResolvedValue({
    key: 'avatars/x.png',
    sizeBytes: 10,
    contentType: 'image/png',
  });
  const storageDelete = jest.fn().mockResolvedValue(undefined);
  const signedUrl = jest.fn().mockResolvedValue('https://signed/avatar');

  // History (AUD-01): the row lock, the conditional soft delete and the event table.
  const queryRaw = jest.fn().mockResolvedValue([]);
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const auditCreateMany = jest.fn();
  // Teams v1: the team lock a team change takes.
  const executeRaw = jest.fn().mockResolvedValue(1);

  const tx = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    user: { create, update, updateMany, findUniqueOrThrow, findFirst, count },
    // The assigned role, re-read after the write (ADR-0101).
    role: { findFirst: roleFindFirst },
    userModulePermission: {
      deleteMany: permissionDeleteMany,
      createMany: permissionCreateMany,
    },
    auditEvent: { createMany: auditCreateMany },
  };

  const prisma = {
    user: {
      findMany,
      findFirst,
      count,
      create,
      update,
      updateMany,
      findUniqueOrThrow,
    },
    role: { findFirst: roleFindFirst, findMany: roleFindMany },
    leadForm: { findFirst: leadFormFindFirst },
    pipeline: { findMany: pipelineFindMany },
    userModulePermission: {
      deleteMany: permissionDeleteMany,
      createMany: permissionCreateMany,
    },
    auditEvent: { createMany: auditCreateMany },
    // Callback transactions run against `tx`; array ones resolve their operations.
    $transaction: jest.fn((arg: ((t: typeof tx) => unknown) | unknown[]) =>
      typeof arg === 'function' ? arg(tx) : Promise.all(arg),
    ),
  } as unknown as PrismaService;
  const refreshTokens = { revokeAllForUser } as unknown as RefreshTokenService;
  const currentUser = {
    resolve: jest
      .fn()
      .mockResolvedValue({ id: actorId, role: UserRole.SUPERADMIN }),
  } as unknown as CurrentUserService;
  const storage = {
    enabled: true,
    put: storagePut,
    getSignedDownloadUrl: signedUrl,
    delete: storageDelete,
  };

  const service = new UsersService(prisma, refreshTokens, currentUser, storage);
  return {
    service,
    findMany,
    findFirst,
    count,
    create,
    update,
    findUniqueOrThrow,
    roleFindFirst,
    roleFindMany,
    leadFormFindFirst,
    pipelineFindMany,
    permissionDeleteMany,
    permissionCreateMany,
    revokeAllForUser,
    storage,
    storagePut,
    storageDelete,
    signedUrl,
    queryRaw,
    updateMany,
    auditCreateMany,
    executeRaw,
  };
}

/** The rows each history write received, flattened across calls. */
function auditRows(createMany: jest.Mock): Record<string, unknown>[] {
  return (createMany.mock.calls as [{ data: Record<string, unknown>[] }][])
    .map(([arg]) => arg.data)
    .flat();
}

function query(overrides: Partial<ListUsersQueryDto> = {}): ListUsersQueryDto {
  return Object.assign(new ListUsersQueryDto(), overrides);
}

const CREATE_DTO = {
  firstName: 'New',
  lastName: 'Member',
  email: 'new@emarath.com',
  phone: '971500000123',
  password: 'Str0ngPass!',
  roleId: ROLE_ID,
  pipelines: ['Lead Pipeline'],
  leadFormId: FORM_ID,
};

describe('UsersService.list', () => {
  it('returns a page plus the total, excluding soft-deleted accounts', async () => {
    const { service, findMany, count } = makeService();
    findMany.mockResolvedValue([userRow()]);
    count.mockResolvedValue(7);

    const result = await service.list(query({ page: 2, size: 10 }));

    expect(result.total).toBe(7);
    expect(result.rows[0].roleName).toBe('Sales Agent');

    const args = (findMany.mock.calls as unknown[][])[0][0] as {
      where: Record<string, unknown>;
      skip: number;
      take: number;
    };
    expect(args.where).toMatchObject({ deletedAt: null });
    expect(args.skip).toBe(10);
    expect(args.take).toBe(10);
  });

  it('lists an avatar as absent while file storage is off (ADR-0106)', async () => {
    const { service, findMany, count, storage, signedUrl } = makeService();
    storage.enabled = false;
    findMany.mockResolvedValue([userRow({ avatarKey: 'avatars/a.png' })]);
    count.mockResolvedValue(1);

    const result = await service.list(query());

    expect(result.rows[0].avatarUrl).toBeNull();
    expect(signedUrl).not.toHaveBeenCalled();
  });

  it('never selects the password hash', async () => {
    const { service, findMany, count } = makeService();
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);

    await service.list(query());

    const args = (findMany.mock.calls as unknown[][])[0][0] as {
      select: Record<string, boolean>;
    };
    expect(args.select).not.toHaveProperty('passwordHash');
    expect(args.select.email).toBe(true);
  });

  it('filters by role and searches five profile fields', async () => {
    const { service, findMany, count } = makeService();
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);

    await service.list(
      query({ role: UserRole.SALES_MANAGER, search: 'ansar' }),
    );

    const args = (findMany.mock.calls as unknown[][])[0][0] as {
      where: { role: UserRole; OR?: Record<string, unknown>[] };
    };
    expect(args.where.role).toBe(UserRole.SALES_MANAGER);
    expect(args.where.OR).toHaveLength(5);
  });
});

describe('UsersService.create', () => {
  function arrange(overrides: Record<string, unknown> = {}) {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(null); // no credential clash
    mocks.roleFindFirst.mockResolvedValue({ baseRole: UserRole.SALES_AGENT });
    mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });
    mocks.create.mockResolvedValue({ id: OTHER });
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow(overrides));
    return mocks;
  }

  it('composes name from first + last and resolves the enum from the named role', async () => {
    const { service, create } = arrange();

    await service.create({ ...CREATE_DTO });

    const args = (create.mock.calls as unknown[][])[0][0] as {
      data: Record<string, unknown>;
    };
    expect(args.data.name).toBe('New Member');
    expect(args.data.firstName).toBe('New');
    expect(args.data.role).toBe(UserRole.SALES_AGENT);
    expect(args.data.roleId).toBe(ROLE_ID);
  });

  it('hashes the password and never stores plaintext', async () => {
    const { service, create } = arrange();

    await service.create({ ...CREATE_DTO });

    const args = (create.mock.calls as unknown[][])[0][0] as {
      data: { passwordHash: string };
    };
    expect(args.data.passwordHash).not.toBe(CREATE_DTO.password);
    expect(args.data.passwordHash).toMatch(/^\$2[aby]\$/);
  });

  it('persists the permission matrix inside the create transaction', async () => {
    const { service, permissionCreateMany } = arrange();

    await service.create({
      ...CREATE_DTO,
      permissions: [
        { module: 'LEADS', canView: true, canAdd: true, canEdit: false },
        { module: 'DASHBOARD', canView: true },
        { module: 'REPORTS' }, // all-off rows are not stored
      ],
    });

    const args = (permissionCreateMany.mock.calls as unknown[][])[0][0] as {
      data: { module: string }[];
    };
    expect(args.data.map((row) => row.module)).toEqual(['LEADS', 'DASHBOARD']);
  });

  it('rejects a permission flag the catalogue marks inapplicable', async () => {
    const { service, create } = arrange();

    await expect(
      service.create({
        ...CREATE_DTO,
        // Dashboard's Add cell is disabled in the reference.
        permissions: [{ module: 'DASHBOARD', canAdd: true }],
      }),
    ).rejects.toThrow(/does not support/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a pipeline that is not in the catalogue', async () => {
    const { service, create } = arrange();

    await expect(
      service.create({ ...CREATE_DTO, pipelines: ['Not A Pipeline'] }),
    ).rejects.toThrow(/not a known pipeline/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects an unknown lead form id', async () => {
    const mocks = arrange();
    mocks.leadFormFindFirst.mockResolvedValue(null);

    await expect(mocks.service.create({ ...CREATE_DTO })).rejects.toThrow(
      /lead form does not exist/i,
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown role id', async () => {
    const mocks = arrange();
    mocks.roleFindFirst.mockResolvedValue(null);

    await expect(mocks.service.create({ ...CREATE_DTO })).rejects.toThrow(
      /role does not exist/i,
    );
  });

  it('rejects an email held by a soft-deleted account, not the unique index', async () => {
    const mocks = arrange();
    mocks.findFirst.mockResolvedValue({
      email: CREATE_DTO.email,
      username: 'new',
      deletedAt: new Date(),
    });

    await expect(
      mocks.service.create({ ...CREATE_DTO }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('UsersService.update', () => {
  function arrange() {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());
    mocks.update.mockResolvedValue({ id: OTHER });
    return mocks;
  }

  it('refuses to let an admin deactivate their own account', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow({ id: ACTOR }));

    await expect(
      mocks.service.update(ACTOR, { isActive: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('refuses to let an admin change their own role', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow({ id: ACTOR }));

    await expect(
      mocks.service.update(ACTOR, {
        roleId: '55555555-5555-5555-5555-555555555555',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('refuses a member reporting to themselves', async () => {
    const mocks = arrange();

    await expect(
      mocks.service.update(OTHER, { reportingToId: OTHER }),
    ).rejects.toThrow(/report to themselves/i);
  });

  it('replaces the permission matrix in one transaction', async () => {
    const mocks = arrange();

    await mocks.service.update(OTHER, {
      permissions: [{ module: 'CALLS', canView: true, canAdd: true }],
    });

    expect(mocks.permissionDeleteMany).toHaveBeenCalledWith({
      where: { userId: OTHER },
    });
    const args = (
      mocks.permissionCreateMany.mock.calls as unknown[][]
    )[0][0] as {
      data: { module: string; canView: boolean }[];
    };
    expect(args.data).toEqual([
      {
        userId: OTHER,
        module: 'CALLS',
        canView: true,
        canAdd: true,
        canEdit: false,
      },
    ]);
  });

  it('leaves the matrix alone when the edit does not send permissions', async () => {
    const mocks = arrange();

    await mocks.service.update(OTHER, { jobTitle: 'QC' });

    expect(mocks.permissionDeleteMany).not.toHaveBeenCalled();
    expect(mocks.permissionCreateMany).not.toHaveBeenCalled();
  });

  it('recomposes name when a half changes and revokes sessions on deactivation', async () => {
    const mocks = arrange();

    await mocks.service.update(OTHER, {
      firstName: 'Renamed',
      isActive: false,
    });

    const args = (mocks.update.mock.calls as unknown[][])[0][0] as {
      data: { name?: string };
    };
    expect(args.data.name).toBe('Renamed Agent One');
    expect(mocks.revokeAllForUser).toHaveBeenCalledWith(OTHER);
  });

  it('404s an unknown team member', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(null);

    await expect(
      mocks.service.update(OTHER, { jobTitle: 'X' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('UsersService.setAvatar', () => {
  const png = {
    originalname: 'me.png',
    mimetype: 'image/png',
    size: 1024,
    buffer: Buffer.from('x'),
  } as Express.Multer.File;

  it('stores a PNG through the storage port and saves the key', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.update.mockResolvedValue({ id: OTHER });

    const result = await mocks.service.setAvatar(OTHER, png);

    expect(mocks.storagePut).toHaveBeenCalledWith(
      expect.objectContaining({ keyPrefix: 'avatars' }),
    );
    expect(result.avatarUrl).toBe('https://signed/avatar');
    expect(mocks.storageDelete).not.toHaveBeenCalled();
  });

  it('replaces (deletes) a previous picture', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(
      liveRow({ avatarKey: 'avatars/old.png' }),
    );
    mocks.update.mockResolvedValue({ id: OTHER });

    await mocks.service.setAvatar(OTHER, png);

    expect(mocks.storageDelete).toHaveBeenCalledWith('avatars/old.png');
  });

  it('rejects a non-image type before touching storage', async () => {
    const mocks = makeService();

    await expect(
      mocks.service.setAvatar(OTHER, {
        ...png,
        originalname: 'notes.pdf',
      }),
    ).rejects.toThrow(/PNG or JPG/i);
    expect(mocks.storagePut).not.toHaveBeenCalled();
  });

  it('rejects a file over 5MB before touching storage', async () => {
    const mocks = makeService();

    await expect(
      mocks.service.setAvatar(OTHER, {
        ...png,
        size: 5 * 1024 * 1024 + 1,
      }),
    ).rejects.toThrow(/5MB or smaller/i);
    expect(mocks.storagePut).not.toHaveBeenCalled();
  });
});

describe('UsersService.remove / setPassword', () => {
  it('refuses to let an admin delete their own account', async () => {
    const { service, update, updateMany } = makeService();

    await expect(service.remove(ACTOR)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('soft-deletes and revokes sessions rather than hard-deleting', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.remove(OTHER);

    const args = (mocks.updateMany.mock.calls as unknown[][])[0][0] as {
      where: { id: string; deletedAt: null };
      data: { deletedAt: Date };
    };
    expect(args.where).toEqual({ id: OTHER, deletedAt: null });
    expect(args.data.deletedAt).toBeInstanceOf(Date);
    expect(mocks.revokeAllForUser).toHaveBeenCalledWith(OTHER);
  });

  it('setPassword stores a hash and revokes every session of that account', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.update.mockResolvedValue(userRow());

    await mocks.service.setPassword(OTHER, 'BrandNewPass1');

    const args = (mocks.update.mock.calls as unknown[][])[0][0] as {
      data: { passwordHash: string };
    };
    expect(args.data.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(mocks.revokeAllForUser).toHaveBeenCalledWith(OTHER);
  });
});

describe('UsersService.detail', () => {
  it('returns the full wizard configuration including the matrix', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(detailRow());

    const detail = await mocks.service.detail(OTHER);

    expect(detail.pipelines).toEqual(['Lead Pipeline']);
    expect(detail.whatsappInboxAccess).toBe('RESTRICTED');
    expect(detail.permissions).toEqual([
      { module: 'LEADS', canView: true, canAdd: true, canEdit: true },
    ]);
    expect(JSON.stringify(detail)).not.toContain('passwordHash');
  });

  it('drops a stored permission row whose module left the catalogue', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(
      detailRow({
        modulePermissions: [
          { module: 'LEADS', canView: true, canAdd: true, canEdit: true },
          { module: 'GPS_MAP', canView: true, canAdd: false, canEdit: false },
        ],
      }),
    );

    const detail = await mocks.service.detail(OTHER);

    expect(detail.permissions.map((entry) => entry.module)).toEqual(['LEADS']);
  });

  it('404s an unknown or removed member', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(null);

    await expect(mocks.service.detail(OTHER)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('UsersService — history (AUD-01)', () => {
  it('records a new member as CREATED with their whole configuration, never the password', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(null);
    mocks.roleFindFirst.mockResolvedValue({ baseRole: UserRole.SALES_AGENT });
    mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });
    mocks.create.mockResolvedValue({ id: OTHER });
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.create({ ...CREATE_DTO });

    const [event] = auditRows(mocks.auditCreateMany);
    expect(event).toMatchObject({
      entityType: 'USER',
      entityId: OTHER,
      leadId: null,
      action: 'CREATED',
      actorType: 'USER',
      actorId: ACTOR,
      source: 'users.create',
      after: expect.objectContaining({
        email: 'agent1@emarath.com',
        roleId: ROLE_ID,
        pipelines: ['Lead Pipeline'],
        permissions: [
          { module: 'LEADS', canView: true, canAdd: true, canEdit: true },
        ],
      }) as unknown,
    });
    expect(JSON.stringify(auditRows(mocks.auditCreateMany))).not.toMatch(
      /password|Str0ngPass/i,
    );
  });

  it('splits an edit into ROLE_CHANGED, PERMISSIONS_CHANGED and UPDATED, each with only its changed fields', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.roleFindFirst.mockResolvedValue({ baseRole: UserRole.SALES_MANAGER });
    const NEW_ROLE = '55555555-5555-5555-5555-555555555555';
    mocks.findUniqueOrThrow
      .mockResolvedValueOnce(detailRow())
      .mockResolvedValueOnce(
        detailRow({
          role: UserRole.SALES_MANAGER,
          roleId: NEW_ROLE,
          jobTitle: 'Team Lead',
          pipelines: ['Complaints', 'Lead Pipeline'],
        }),
      )
      .mockResolvedValue(detailRow());

    await mocks.service.update(OTHER, {
      roleId: NEW_ROLE,
      jobTitle: 'Team Lead',
      pipelines: ['Lead Pipeline', 'Complaints'],
    });

    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    const events = auditRows(mocks.auditCreateMany);
    expect(events.map((event) => event.action)).toEqual([
      'ROLE_CHANGED',
      'PERMISSIONS_CHANGED',
      'UPDATED',
    ]);
    expect(events[0]).toMatchObject({
      source: 'users.update',
      actorId: ACTOR,
      before: { role: UserRole.SALES_AGENT, roleId: ROLE_ID },
      after: { role: UserRole.SALES_MANAGER, roleId: NEW_ROLE },
    });
    expect(events[1]).toMatchObject({
      before: { pipelines: ['Lead Pipeline'] },
      after: { pipelines: ['Complaints', 'Lead Pipeline'] },
    });
    expect(events[2]).toMatchObject({
      before: { jobTitle: 'BDE' },
      after: { jobTitle: 'Team Lead' },
    });
  });

  it('records a deactivation as DEACTIVATED', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow
      .mockResolvedValueOnce(detailRow())
      .mockResolvedValueOnce(detailRow({ isActive: false }))
      .mockResolvedValue(detailRow({ isActive: false }));

    await mocks.service.update(OTHER, { isActive: false });

    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'DEACTIVATED',
        before: { isActive: true },
        after: { isActive: false },
      }),
    ]);
  });

  it('keeps the deactivation reason in the DEACTIVATED event (UM-4)', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow
      .mockResolvedValueOnce(detailRow())
      .mockResolvedValueOnce(detailRow({ isActive: false }))
      .mockResolvedValue(detailRow({ isActive: false }));

    await mocks.service.update(OTHER, {
      isActive: false,
      deactivationReason: 'Left the company',
    });

    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'DEACTIVATED',
        metadata: { reason: 'Left the company' },
      }),
    ]);
  });

  it('refuses a deactivation reason on an edit that does not deactivate, before writing', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());

    await expect(
      mocks.service.update(OTHER, { jobTitle: 'BDE', deactivationReason: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('records nothing for an edit that changes nothing', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.update(OTHER, { jobTitle: 'BDE' });

    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
  });

  it('records nothing when the edit fails inside its transaction', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());
    mocks.update.mockRejectedValue(new Error('write failed'));

    await expect(
      mocks.service.update(OTHER, { jobTitle: 'X' }),
    ).rejects.toThrow('write failed');
    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
  });

  it('records a removal with the account as it stood; a removal that lost the race is a 404 and records nothing', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.remove(OTHER);
    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'DELETED',
        source: 'users.delete',
        before: expect.objectContaining({
          email: 'agent1@emarath.com',
        }) as unknown,
      }),
    ]);

    const late = makeService();
    late.findFirst.mockResolvedValue(liveRow());
    late.findUniqueOrThrow.mockResolvedValue(detailRow());
    late.updateMany.mockResolvedValue({ count: 0 });
    await expect(late.service.remove(OTHER)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(late.auditCreateMany).not.toHaveBeenCalled();
    expect(late.revokeAllForUser).not.toHaveBeenCalled();
  });

  it('records a password change as the bare fact, without the hash', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());

    await mocks.service.setPassword(OTHER, 'BrandNewPass1');

    const events = auditRows(mocks.auditCreateMany);
    expect(events).toEqual([
      expect.objectContaining({
        entityId: OTHER,
        action: 'PASSWORD_CHANGED',
        actorId: ACTOR,
        source: 'users.password',
      }),
    ]);
    expect(events[0].before).toBeUndefined();
    expect(events[0].after).toBeUndefined();
    expect(JSON.stringify(events)).not.toMatch(/\$2[aby]\$|BrandNewPass1/);
  });

  it('records a new profile picture as the stored key it replaced', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(
      liveRow({ avatarKey: 'avatars/old.png' }),
    );

    await mocks.service.setAvatar(OTHER, {
      originalname: 'me.png',
      mimetype: 'image/png',
      size: 1024,
      buffer: Buffer.from('x'),
    } as Express.Multer.File);

    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'UPDATED',
        source: 'users.avatar',
        before: { avatarKey: 'avatars/old.png' },
        after: { avatarKey: 'avatars/x.png' },
      }),
    ]);
  });
});

/*
  Teams v1: the member form's Team field writes the same label the Teams screen does — the
  stored spelling of an existing team in any case, a new name normalised — and only sales users
  join a team. The team lock comes first, as a team rename takes it, so the two cannot deadlock.
*/
describe('UsersService — the Team field (Teams v1)', () => {
  /** `findFirst` answers the team lookup (a `team` filter) with `label`, anything else with `live`. */
  function arrange(
    live = liveRow({ team: null }),
    label: string | null = null,
  ) {
    const mocks = makeService();
    mocks.findFirst.mockImplementation((args: { where: { team?: unknown } }) =>
      Promise.resolve(
        args.where.team !== undefined ? (label ? { team: label } : null) : live,
      ),
    );
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());
    mocks.update.mockResolvedValue({ id: OTHER });
    return mocks;
  }

  const savedTeam = (update: jest.Mock): unknown =>
    ((update.mock.calls as unknown[][])[0][0] as { data: { team?: unknown } })
      .data.team;

  it('stores an existing team typed in another case under its stored spelling, locking teams before the account', async () => {
    const mocks = arrange(liveRow({ team: null }), 'North Team');

    await mocks.service.update(OTHER, { team: 'north   team' });

    expect(savedTeam(mocks.update)).toBe('North Team');
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0],
    );
  });

  it('stores a new team name normalised', async () => {
    const mocks = arrange();

    await mocks.service.update(OTHER, { team: '  New   Team ' });

    expect(savedTeam(mocks.update)).toBe('New Team');
  });

  it('refuses to put a post-sale account in a team, and writes nothing', async () => {
    const mocks = arrange(
      liveRow({ team: null, role: UserRole.LOGISTICS_EXECUTIVE }),
      'Alpha',
    );

    await expect(
      mocks.service.update(OTHER, { team: 'Alpha' }),
    ).rejects.toThrow(/cannot join a team/);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('checks the new role when the same edit changes it', async () => {
    const mocks = arrange(liveRow({ team: null }), 'Alpha');
    mocks.roleFindFirst.mockResolvedValue({
      baseRole: UserRole.LOGISTICS_MANAGER,
    });

    await expect(
      mocks.service.update(OTHER, {
        roleId: '55555555-5555-5555-5555-555555555555',
        team: 'Alpha',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps a label an account already carries, whatever its role, so an older account stays editable', async () => {
    const mocks = arrange(
      liveRow({ team: 'Alpha', role: UserRole.LOGISTICS_EXECUTIVE }),
      'Alpha',
    );

    await mocks.service.update(OTHER, { team: 'Alpha', jobTitle: 'Driver' });

    expect(savedTeam(mocks.update)).toBe('Alpha');
  });

  it('takes the member out of their team with null, without the team lock', async () => {
    const mocks = arrange(liveRow({ team: 'Alpha' }));

    await mocks.service.update(OTHER, { team: null });

    expect(savedTeam(mocks.update)).toBeNull();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('leaves the team alone when the edit does not send it', async () => {
    const mocks = arrange(liveRow({ team: 'Alpha' }));

    await mocks.service.update(OTHER, { jobTitle: 'Lead BDE' });

    expect(savedTeam(mocks.update)).toBeUndefined();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('creates a member in an existing team under its stored spelling', async () => {
    const mocks = arrange(liveRow(), 'Alpha');
    mocks.findFirst.mockImplementation((args: { where: { team?: unknown } }) =>
      Promise.resolve(args.where.team !== undefined ? { team: 'Alpha' } : null),
    );
    mocks.roleFindFirst.mockResolvedValue({ baseRole: UserRole.SALES_AGENT });
    mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });
    mocks.create.mockResolvedValue({ id: OTHER });

    await mocks.service.create({ ...CREATE_DTO, team: 'ALPHA' });

    const args = (mocks.create.mock.calls as unknown[][])[0][0] as {
      data: { team: unknown };
    };
    expect(args.data.team).toBe('Alpha');
  });

  it('refuses a new administrator with a team', async () => {
    const mocks = arrange(liveRow(), null);
    mocks.findFirst.mockResolvedValue(null);
    mocks.roleFindFirst.mockResolvedValue({ baseRole: UserRole.SUPERADMIN });
    mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });

    await expect(
      mocks.service.create({ ...CREATE_DTO, team: 'Alpha' }),
    ).rejects.toThrow(/cannot join a team/);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('UsersService — role assignment and a role re-pointed meanwhile (ADR-0101)', () => {
  const NEW_ROLE = '55555555-5555-4555-8555-555555555555';

  function arrange() {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());
    mocks.update.mockResolvedValue({ id: OTHER });
    mocks.create.mockResolvedValue({ id: OTHER });
    mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });
    return mocks;
  }

  const savedRole = (update: jest.Mock): unknown =>
    ((update.mock.calls as unknown[][])[0][0] as { data: { role?: unknown } })
      .data.role;

  it('keeps the internal role when a save re-sends the role the member already has', async () => {
    const mocks = arrange();

    await mocks.service.update(OTHER, { roleId: ROLE_ID, jobTitle: 'Lead' });

    expect(mocks.roleFindFirst).not.toHaveBeenCalled();
    expect(savedRole(mocks.update)).toBeUndefined();
  });

  it('re-reads a newly assigned role after the write, and stores its base role', async () => {
    const mocks = arrange();
    mocks.roleFindFirst.mockResolvedValue({
      id: NEW_ROLE,
      baseRole: UserRole.SALES_MANAGER,
    });

    await mocks.service.update(OTHER, { roleId: NEW_ROLE });

    expect(savedRole(mocks.update)).toBe(UserRole.SALES_MANAGER);
    expect(mocks.roleFindFirst).toHaveBeenLastCalledWith({
      where: {
        id: NEW_ROLE,
        baseRole: UserRole.SALES_MANAGER,
        deletedAt: null,
      },
      select: { id: true },
    });
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.roleFindFirst.mock.invocationCallOrder[1],
    );
  });

  it('refuses an assignment whose role was re-pointed while it waited, recording nothing', async () => {
    const mocks = arrange();
    mocks.roleFindFirst
      .mockResolvedValueOnce({ baseRole: UserRole.SALES_MANAGER })
      .mockResolvedValueOnce(null);

    await expect(
      mocks.service.update(OTHER, { roleId: NEW_ROLE }),
    ).rejects.toThrow(
      new ConflictException(
        'That role was changed while this was being saved. Reload and try again.',
      ),
    );
    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
    expect(mocks.revokeAllForUser).not.toHaveBeenCalled();
  });

  it('refuses a new member the same way', async () => {
    const mocks = arrange();
    mocks.findFirst.mockResolvedValue(null); // no credential clash
    mocks.roleFindFirst
      .mockResolvedValueOnce({ baseRole: UserRole.SALES_AGENT })
      .mockResolvedValueOnce(null);

    await expect(
      mocks.service.create({ ...CREATE_DTO }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
  });
});

describe('UsersService — held roles are not assignable (RA-1)', () => {
  const MIS_ROLE = '66666666-6666-4666-8666-666666666666';
  const MIS_CUSTOM = '77777777-7777-4777-8777-777777777777';
  const BDM_ROLE = '88888888-8888-4888-8888-888888888888';
  const NEW_ROLE = '99999999-9999-4999-8999-999999999999';
  const REFUSAL = new BadRequestException('This role cannot be assigned yet.');

  const HELD = [
    [
      'the MIS built-in',
      MIS_ROLE,
      { baseRole: UserRole.MIS, systemKey: 'MIS' },
      'MIS_NOT_ACTIVATED',
    ],
    [
      'a custom MIS-based role',
      MIS_CUSTOM,
      { baseRole: UserRole.MIS, systemKey: null },
      'MIS_NOT_ACTIVATED',
    ],
    [
      'the BDM built-in',
      BDM_ROLE,
      { baseRole: UserRole.SALES_MANAGER, systemKey: 'BDM' },
      'BDM_NOT_RELEASED',
    ],
  ] as const;

  it('lists every live role, held ones included, each marked with its hold', async () => {
    const mocks = makeService();
    mocks.roleFindMany.mockResolvedValue([
      {
        id: ROLE_ID,
        name: 'Sales Agent',
        baseRole: UserRole.SALES_AGENT,
        systemKey: 'SALES_AGENT',
      },
      { id: MIS_ROLE, name: 'MIS', baseRole: UserRole.MIS, systemKey: 'MIS' },
      {
        id: MIS_CUSTOM,
        name: 'Reporting',
        baseRole: UserRole.MIS,
        systemKey: null,
      },
      {
        id: BDM_ROLE,
        name: 'BDM',
        baseRole: UserRole.SALES_MANAGER,
        systemKey: 'BDM',
      },
    ]);

    await expect(mocks.service.roles()).resolves.toEqual([
      {
        id: ROLE_ID,
        name: 'Sales Agent',
        baseRole: UserRole.SALES_AGENT,
        assignable: true,
        holdReason: null,
      },
      {
        id: MIS_ROLE,
        name: 'MIS',
        baseRole: UserRole.MIS,
        assignable: false,
        holdReason: 'MIS_NOT_ACTIVATED',
      },
      {
        id: MIS_CUSTOM,
        name: 'Reporting',
        baseRole: UserRole.MIS,
        assignable: false,
        holdReason: 'MIS_NOT_ACTIVATED',
      },
      {
        id: BDM_ROLE,
        name: 'BDM',
        baseRole: UserRole.SALES_MANAGER,
        assignable: false,
        holdReason: 'BDM_NOT_RELEASED',
      },
    ]);
    expect(mocks.roleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deletedAt: null } }),
    );
  });

  it.each(HELD)(
    'refuses a new member with %s (400): nothing is created, the refusal is recorded on the role',
    async (_label, roleId, role, hold) => {
      const mocks = makeService();
      mocks.findFirst.mockResolvedValue(null); // no credential clash
      mocks.roleFindFirst.mockResolvedValue(role);
      mocks.leadFormFindFirst.mockResolvedValue({ id: FORM_ID });

      await expect(
        mocks.service.create({ ...CREATE_DTO, roleId }),
      ).rejects.toThrow(REFUSAL);

      expect(mocks.create).not.toHaveBeenCalled();
      const rows = auditRows(mocks.auditCreateMany);
      expect(rows).toEqual([
        {
          entityType: 'ROLE',
          entityId: roleId,
          leadId: null,
          action: 'ASSIGN_BLOCKED',
          actorType: 'USER',
          actorId: ACTOR,
          source: 'users.create',
          before: undefined,
          after: undefined,
          metadata: { reason: 'ROLE_HELD', hold },
        },
      ]);
      // Codes and ids only: nothing the form held about the person.
      const recorded = JSON.stringify(rows);
      for (const value of [
        CREATE_DTO.email,
        CREATE_DTO.phone,
        CREATE_DTO.firstName,
        CREATE_DTO.lastName,
        CREATE_DTO.password,
      ]) {
        expect(recorded).not.toContain(value);
      }
    },
  );

  it.each(HELD)(
    'refuses moving a member to %s (400): nothing changes, the refusal names the account',
    async (_label, roleId, role, hold) => {
      const mocks = makeService();
      mocks.findFirst.mockResolvedValue(liveRow());
      mocks.roleFindFirst.mockResolvedValue(role);

      await expect(mocks.service.update(OTHER, { roleId })).rejects.toThrow(
        REFUSAL,
      );

      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.revokeAllForUser).not.toHaveBeenCalled();
      expect(auditRows(mocks.auditCreateMany)).toEqual([
        expect.objectContaining({
          entityType: 'ROLE',
          entityId: roleId,
          action: 'ASSIGN_BLOCKED',
          actorId: ACTOR,
          source: 'users.update',
          metadata: { reason: 'ROLE_HELD', hold, userId: OTHER },
        }),
      ]);
    },
  );

  it('keeps a member who already holds a held role editable: re-sending it is no assignment', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(
      liveRow({ role: UserRole.MIS, roleId: MIS_ROLE }),
    );
    mocks.findUniqueOrThrow.mockResolvedValue(
      detailRow({ role: UserRole.MIS, roleId: MIS_ROLE }),
    );
    mocks.update.mockResolvedValue({ id: OTHER });

    await mocks.service.update(OTHER, {
      roleId: MIS_ROLE,
      jobTitle: 'Analyst',
    });

    expect(mocks.roleFindFirst).not.toHaveBeenCalled();
    const data = (
      (mocks.update.mock.calls as unknown[][])[0][0] as {
        data: Record<string, unknown>;
      }
    ).data;
    expect(data.role).toBeUndefined();
    expect(data.jobTitle).toBe('Analyst');
    expect(
      auditRows(mocks.auditCreateMany).some(
        (row) => row.action === 'ASSIGN_BLOCKED',
      ),
    ).toBe(false);
  });

  it('still assigns a role that is not held', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(liveRow());
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());
    mocks.update.mockResolvedValue({ id: OTHER });
    mocks.roleFindFirst.mockResolvedValue({
      id: NEW_ROLE,
      baseRole: UserRole.SALES_MANAGER,
      systemKey: 'SALES_MANAGER',
    });

    await mocks.service.update(OTHER, { roleId: NEW_ROLE });

    const data = (
      (mocks.update.mock.calls as unknown[][])[0][0] as {
        data: Record<string, unknown>;
      }
    ).data;
    expect(data.role).toBe(UserRole.SALES_MANAGER);
    expect(
      auditRows(mocks.auditCreateMany).some(
        (row) => row.action === 'ASSIGN_BLOCKED',
      ),
    ).toBe(false);
  });

  it('still refuses (400) when the refusal cannot be recorded', async () => {
    const mocks = makeService();
    mocks.findFirst.mockResolvedValue(null);
    mocks.roleFindFirst.mockResolvedValue({
      baseRole: UserRole.MIS,
      systemKey: 'MIS',
    });
    mocks.auditCreateMany.mockRejectedValue(new Error('audit store down'));

    await expect(
      mocks.service.create({ ...CREATE_DTO, roleId: MIS_ROLE }),
    ).rejects.toThrow(REFUSAL);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('UsersService — the last active Admin (LA-1)', () => {
  const ADMIN_ROLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ADMIN_CUSTOM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const AGENT_ROLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const ADMIN_LOCK = 7_201_200;
  const TEAMS_LOCK = 7_201_100;
  const REFUSAL = new ConflictException(
    'At least one active Admin must remain.',
  );
  const ACTIVE_ADMIN = {
    role: UserRole.SUPERADMIN,
    isActive: true,
    deletedAt: null,
  };

  /** An Admin target; `lastAdmin` decides what the count under the lock finds. */
  function arrange(lastAdmin: boolean) {
    const mocks = makeService();
    mocks.findFirst
      .mockResolvedValueOnce(
        liveRow({ role: UserRole.SUPERADMIN, roleId: ADMIN_ROLE, team: null }),
      )
      .mockResolvedValueOnce({ id: OTHER }); // the target, re-read under the lock
    mocks.count.mockResolvedValue(lastAdmin ? 0 : 1);
    mocks.update.mockResolvedValue({ id: OTHER });
    mocks.findUniqueOrThrow.mockResolvedValue(
      detailRow({ role: UserRole.SUPERADMIN }),
    );
    return mocks;
  }

  /** Each advisory lock the transaction took, by its key, in order. */
  const advisoryKeys = (executeRaw: jest.Mock): unknown[] =>
    (executeRaw.mock.calls as unknown[][]).map((call) => call[1]);

  it('refuses deactivating the last active Admin: nothing changes, the attempt is recorded', async () => {
    const mocks = arrange(true);

    await expect(
      mocks.service.update(OTHER, { isActive: false }),
    ).rejects.toThrow(REFUSAL);

    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.revokeAllForUser).not.toHaveBeenCalled();
    expect(auditRows(mocks.auditCreateMany)).toEqual([
      {
        entityType: 'USER',
        entityId: OTHER,
        leadId: null,
        action: 'UPDATE_BLOCKED',
        actorType: 'USER',
        actorId: ACTOR,
        source: 'users.update',
        before: undefined,
        after: undefined,
        metadata: { reason: 'LAST_ADMIN', requested: { isActive: false } },
      },
    ]);
  });

  it('refuses moving the last active Admin to a role that is not Admin', async () => {
    const mocks = arrange(true);
    mocks.roleFindFirst.mockResolvedValue({
      baseRole: UserRole.SALES_AGENT,
      systemKey: 'SALES_AGENT',
    });

    await expect(
      mocks.service.update(OTHER, { roleId: AGENT_ROLE }),
    ).rejects.toThrow(REFUSAL);

    expect(mocks.update).not.toHaveBeenCalled();
    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'UPDATE_BLOCKED',
        metadata: {
          reason: 'LAST_ADMIN',
          requested: { roleId: AGENT_ROLE, baseRole: UserRole.SALES_AGENT },
        },
      }),
    ]);
  });

  it('refuses deleting the last active Admin: nothing is deleted, sessions stay', async () => {
    const mocks = arrange(true);

    await expect(mocks.service.remove(OTHER)).rejects.toThrow(REFUSAL);

    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.revokeAllForUser).not.toHaveBeenCalled();
    expect(auditRows(mocks.auditCreateMany)).toEqual([
      expect.objectContaining({
        entityType: 'USER',
        entityId: OTHER,
        action: 'DELETE_BLOCKED',
        actorId: ACTOR,
        source: 'users.delete',
        metadata: { reason: 'LAST_ADMIN' },
      }),
    ]);
  });

  it('counts only the live, active Admins other than the target, under the lock', async () => {
    const mocks = arrange(true);

    await expect(
      mocks.service.update(OTHER, { isActive: false }),
    ).rejects.toThrow(REFUSAL);

    expect(mocks.findFirst).toHaveBeenLastCalledWith({
      where: { id: OTHER, ...ACTIVE_ADMIN },
      select: { id: true },
    });
    expect(mocks.count).toHaveBeenCalledWith({
      where: { ...ACTIVE_ADMIN, id: { not: OTHER } },
    });
    expect(advisoryKeys(mocks.executeRaw)).toEqual([ADMIN_LOCK]);
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0],
    );
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.count.mock.invocationCallOrder[0],
    );
  });

  it('lets an Admin be deactivated, demoted or deleted while another active Admin remains', async () => {
    const deactivate = arrange(false);
    await deactivate.service.update(OTHER, { isActive: false });
    expect(deactivate.update).toHaveBeenCalledTimes(1);
    expect(deactivate.revokeAllForUser).toHaveBeenCalledWith(OTHER);

    const demote = arrange(false);
    demote.roleFindFirst.mockResolvedValue({
      baseRole: UserRole.SALES_AGENT,
      systemKey: 'SALES_AGENT',
    });
    await demote.service.update(OTHER, { roleId: AGENT_ROLE });
    expect(demote.update).toHaveBeenCalledTimes(1);

    const remove = arrange(false);
    await remove.service.remove(OTHER);
    expect(remove.updateMany).toHaveBeenCalledTimes(1);
    expect(remove.revokeAllForUser).toHaveBeenCalledWith(OTHER);

    for (const mocks of [deactivate, demote, remove]) {
      expect(
        auditRows(mocks.auditCreateMany).some((row) =>
          String(row.action).endsWith('_BLOCKED'),
        ),
      ).toBe(false);
    }
  });

  it('does not count when the target is not an active Admin', async () => {
    const mocks = makeService();
    mocks.findFirst
      .mockResolvedValueOnce(liveRow())
      .mockResolvedValueOnce(null); // not an active Admin
    mocks.update.mockResolvedValue({ id: OTHER });
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.update(OTHER, { isActive: false });

    expect(mocks.count).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('takes the admin lock first, then the team lock, then the account lock', async () => {
    const mocks = makeService();
    mocks.findFirst.mockImplementation(
      (args: { where: Record<string, unknown> }) =>
        Promise.resolve(
          args.where.team !== undefined
            ? { team: 'Sales' } // the team label lookup
            : args.where.role === UserRole.SUPERADMIN
              ? null // the target is not an Admin
              : liveRow(),
        ),
    );
    mocks.update.mockResolvedValue({ id: OTHER });
    mocks.findUniqueOrThrow.mockResolvedValue(detailRow());

    await mocks.service.update(OTHER, { isActive: false, team: 'Sales' });

    expect(advisoryKeys(mocks.executeRaw)).toEqual([ADMIN_LOCK, TEAMS_LOCK]);
    expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0],
    );
  });

  it('leaves an ordinary edit, and a move between Admin-based roles, without the admin lock', async () => {
    const edit = arrange(true);
    await edit.service.update(OTHER, { jobTitle: 'Head of Ops' });
    expect(advisoryKeys(edit.executeRaw)).not.toContain(ADMIN_LOCK);
    expect(edit.count).not.toHaveBeenCalled();

    const toCustomAdmin = arrange(true);
    toCustomAdmin.roleFindFirst.mockResolvedValue({
      baseRole: UserRole.SUPERADMIN,
      systemKey: null,
    });
    await toCustomAdmin.service.update(OTHER, { roleId: ADMIN_CUSTOM });
    expect(advisoryKeys(toCustomAdmin.executeRaw)).not.toContain(ADMIN_LOCK);
    expect(toCustomAdmin.update).toHaveBeenCalledTimes(1);
  });

  it('takes the admin lock on every delete', async () => {
    const mocks = arrange(false);

    await mocks.service.remove(OTHER);

    expect(advisoryKeys(mocks.executeRaw)).toEqual([ADMIN_LOCK]);
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0],
    );
  });

  it('still refuses (409) when the refusal cannot be recorded', async () => {
    const mocks = arrange(true);
    mocks.auditCreateMany.mockRejectedValue(new Error('audit store down'));

    await expect(mocks.service.remove(OTHER)).rejects.toThrow(REFUSAL);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

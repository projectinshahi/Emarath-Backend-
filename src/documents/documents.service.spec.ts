import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DocumentsService } from './documents.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';

const file = (): Express.Multer.File =>
  ({
    buffer: Buffer.from('bytes'),
    originalname: 'combo.png',
    mimetype: 'image/png',
    size: 5,
  }) as Express.Multer.File;

const dto = (over: Partial<CreateDocumentDto> = {}): CreateDocumentDto => ({
  title: 'Product Images',
  ...over,
});

const storedRow = {
  id: 'doc-1',
  title: 'Product Images',
  fileName: 'combo.png',
  storageKey: 'documents/uuid/combo.png',
  sizeBytes: 5,
  contentType: 'image/png',
  category: null,
  createdAt: new Date('2026-06-12T11:56:24.000Z'),
  uploader: { id: 'user-1', name: 'Ahamed Emarath' },
  access: [{ user: { id: 'user-2', name: 'Agent Two' } }],
};

/** A row as DOCUMENT_LIST_SELECT projects it (keeps `storageKey`). */
const listRow = {
  id: 'doc-1',
  title: 'Product Images',
  fileName: 'combo.png',
  storageKey: 'documents/uuid/combo.png',
  sizeBytes: 5,
  contentType: 'image/png',
  createdAt: new Date('2026-06-12T11:56:24.000Z'),
  uploader: { id: 'user-1', name: 'Ahamed Emarath' },
  access: [{ user: { id: 'user-2', name: 'Agent Two' } }],
};

describe('DocumentsService', () => {
  let service: DocumentsService;
  let prisma: {
    document: {
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let storage: {
    enabled: boolean;
    put: jest.Mock;
    getSignedDownloadUrl: jest.Mock;
    delete: jest.Mock;
  };
  let currentUser: { resolve: jest.Mock };
  // The writes' own transaction (AUD-01): the same create/update/deleteMany doubles, plus the
  // row lock, the locked re-read and the event table.
  let tx: {
    $queryRaw: jest.Mock;
    document: Record<string, jest.Mock>;
    auditEvent: { createMany: jest.Mock };
  };

  beforeEach(() => {
    prisma = {
      document: {
        create: jest.fn().mockResolvedValue(storedRow),
        findMany: jest.fn().mockReturnValue('findMany-op'),
        count: jest.fn().mockReturnValue('count-op'),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'doc-1', uploaderId: 'user-1' }),
        update: jest.fn().mockResolvedValue(storedRow),
        delete: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      // The list composes [findMany, count] and awaits them together; the mock resolves the
      // tuple so the two ops need no real client. A write's callback runs against `tx`.
      $transaction: jest.fn((arg: unknown) =>
        typeof arg === 'function'
          ? (arg as (client: typeof tx) => unknown)(tx)
          : Promise.resolve([[listRow], 1]),
      ),
    };
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      document: {
        create: prisma.document.create,
        update: prisma.document.update,
        deleteMany: prisma.document.deleteMany,
        findUniqueOrThrow: jest.fn().mockResolvedValue(storedRow),
        // Every requested row still exists unless a test says otherwise.
        findMany: jest.fn((args: { where: { id: { in: string[] } } }) =>
          Promise.resolve(args.where.id.in.map((id) => ({ ...storedRow, id }))),
        ),
      },
      auditEvent: { createMany: jest.fn() },
    };
    storage = {
      put: jest.fn().mockResolvedValue({
        key: 'documents/uuid/combo.png',
        sizeBytes: 5,
        contentType: 'image/png',
      }),
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://signed/link'),
      delete: jest.fn().mockResolvedValue(undefined),
      enabled: true,
    };
    currentUser = {
      resolve: jest
        .fn()
        .mockResolvedValue({ id: 'user-1', role: 'SALES_MANAGER' }),
    };
    service = new DocumentsService(
      prisma as unknown as PrismaService,
      storage,
      currentUser,
    );
  });

  /** The Document.create data arg, in the house `mock.calls` narrowing style. */
  const createData = (): Record<string, unknown> =>
    (
      (prisma.document.create.mock.calls as unknown[][])[0][0] as {
        data: Record<string, unknown>;
      }
    ).data;

  it('stores the file through StorageService and persists metadata + access', async () => {
    const result = await service.create(file(), dto({ userIds: ['user-2'] }));

    const put = (storage.put.mock.calls as unknown[][])[0][0] as {
      body: Buffer;
      originalFileName: string;
      contentType: string;
      keyPrefix: string;
    };
    expect(put.keyPrefix).toBe('documents');
    expect(put.originalFileName).toBe('combo.png');
    expect(put.contentType).toBe('image/png');
    expect(Buffer.isBuffer(put.body)).toBe(true);

    const data = createData();
    expect(data.storageKey).toBe('documents/uuid/combo.png');
    expect(data.uploader).toEqual({ connect: { id: 'user-1' } });
    expect(data.access).toEqual({
      create: [{ user: { connect: { id: 'user-2' } } }],
    });
    expect(result.downloadUrl).toBe('https://signed/link');
    expect(result.uploadedBy).toEqual({ id: 'user-1', name: 'Ahamed Emarath' });
    expect(result.access).toEqual([{ id: 'user-2', name: 'Agent Two' }]);
  });

  it('defaults to owner-only access when no users are selected', async () => {
    await service.create(file(), dto());
    expect(createData().access).toEqual({ create: [] });
  });

  it('rejects a request with no file and never touches storage', async () => {
    await expect(service.create(undefined, dto())).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('removes the stored object and returns a clear error when the write fails', async () => {
    prisma.document.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('fk', {
        code: 'P2003',
        clientVersion: 'x',
      }),
    );

    await expect(
      service.create(file(), dto({ userIds: ['ghost'] })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.delete).toHaveBeenCalledWith('documents/uuid/combo.png');
  });

  /** The `where` passed to the mocked findMany, for scope/order assertions. */
  const findManyArg = (): {
    where: Record<string, unknown>;
    orderBy: unknown;
    skip: number;
    take: number;
  } =>
    (prisma.document.findMany.mock.calls as unknown[][])[0][0] as {
      where: Record<string, unknown>;
      orderBy: unknown;
      skip: number;
      take: number;
    };

  const listQuery = (
    over: Partial<ListDocumentsQueryDto> = {},
  ): ListDocumentsQueryDto => ({
    page: 1,
    size: 25,
    sort: 'createdAt',
    direction: 'desc',
    ...over,
  });

  it('lists a scoped page with a signed link per row and the total', async () => {
    const result = await service.list(listQuery());

    expect(result.total).toBe(1);
    expect(result.rows).toEqual([
      {
        id: 'doc-1',
        title: 'Product Images',
        fileName: 'combo.png',
        sizeBytes: 5,
        contentType: 'image/png',
        createdAt: '2026-06-12T11:56:24.000Z',
        uploadedBy: { id: 'user-1', name: 'Ahamed Emarath' },
        access: [{ id: 'user-2', name: 'Agent Two' }],
        downloadUrl: 'https://signed/link',
      },
    ]);
    // The link is minted from the storage key; the key itself is never in the row.
    expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
      'documents/uuid/combo.png',
      { downloadName: 'combo.png' },
    );
    const arg = findManyArg();
    expect(arg.skip).toBe(0);
    expect(arg.take).toBe(25);
  });

  it('scopes the query so a caller only loads documents they may access', async () => {
    await service.list(listQuery());

    // SALES_MANAGER (user-1): owner-or-granted, never the whole table.
    expect(findManyArg().where).toEqual({
      deletedAt: null,
      OR: [
        { uploaderId: 'user-1' },
        { access: { some: { userId: 'user-1' } } },
      ],
    });
    // The count runs over the same scoped where (page and total cannot disagree).
    const countArg = (
      prisma.document.count.mock.calls as unknown[][]
    )[0][0] as {
      where: Record<string, unknown>;
    };
    expect(countArg.where).toEqual(findManyArg().where);
  });

  it('orders by the uploader relation when sorting by uploadedBy', async () => {
    await service.list(listQuery({ sort: 'uploadedBy', direction: 'asc' }));
    expect(findManyArg().orderBy).toEqual([
      { uploader: { name: 'asc' } },
      { id: 'asc' },
    ]);
  });

  it('ANDs the file-type filter into the scope, matching on the extension', async () => {
    await service.list(listQuery({ type: 'png' }));

    const scope = {
      deletedAt: null,
      OR: [
        { uploaderId: 'user-1' },
        { access: { some: { userId: 'user-1' } } },
      ],
    };
    const expected = {
      AND: [
        scope,
        { OR: [{ fileName: { endsWith: '.png', mode: 'insensitive' } }] },
      ],
    };
    // The narrowed where gates page AND count, so a filtered total can't disagree.
    expect(findManyArg().where).toEqual(expected);
    const countArg = (
      prisma.document.count.mock.calls as unknown[][]
    )[0][0] as { where: Record<string, unknown> };
    expect(countArg.where).toEqual(expected);
  });

  it('matches both .jpg and .jpeg for the JPG filter', async () => {
    await service.list(listQuery({ type: 'jpg' }));
    const and = (findManyArg().where as { AND: Record<string, unknown>[] }).AND;
    expect(and[1]).toEqual({
      OR: [
        { fileName: { endsWith: '.jpg', mode: 'insensitive' } },
        { fileName: { endsWith: '.jpeg', mode: 'insensitive' } },
      ],
    });
  });

  it('leaves the where as the bare scope when no type is selected (AC3)', async () => {
    await service.list(listQuery());
    expect(findManyArg().where).toEqual({
      deletedAt: null,
      OR: [
        { uploaderId: 'user-1' },
        { access: { some: { userId: 'user-1' } } },
      ],
    });
  });

  // --- DOC-07.1 search (by name) ---

  const scopeWhere = {
    deletedAt: null,
    OR: [{ uploaderId: 'user-1' }, { access: { some: { userId: 'user-1' } } }],
  };

  it('searches by name (title), case-insensitive partial, ANDed into scope', async () => {
    await service.list(listQuery({ search: 'combo' }));

    const expected = {
      AND: [scopeWhere, { title: { contains: 'combo', mode: 'insensitive' } }],
    };
    // Search gates page AND count over the same scoped where.
    expect(findManyArg().where).toEqual(expected);
    const countArg = (
      prisma.document.count.mock.calls as unknown[][]
    )[0][0] as { where: Record<string, unknown> };
    expect(countArg.where).toEqual(expected);
  });

  it('escapes LIKE wildcards in the search term', async () => {
    await service.list(listQuery({ search: '50%_x' }));
    const and = (findManyArg().where as { AND: Record<string, unknown>[] }).AND;
    expect(and[1]).toEqual({
      title: { contains: '50\\%\\_x', mode: 'insensitive' },
    });
  });

  it('treats a whitespace-only search as no search (bare scope, AC5)', async () => {
    await service.list(listQuery({ search: '   ' }));
    expect(findManyArg().where).toEqual(scopeWhere);
  });

  it('combines search with the type filter, both ANDed into scope (AC3)', async () => {
    await service.list(listQuery({ type: 'png', search: 'combo' }));
    const and = (findManyArg().where as { AND: Record<string, unknown>[] }).AND;
    // Scope always leads, so search+type can only narrow, never widen visibility.
    expect(and[0]).toEqual(scopeWhere);
    expect(and[1]).toEqual({
      OR: [{ fileName: { endsWith: '.png', mode: 'insensitive' } }],
    });
    expect(and[2]).toEqual({
      title: { contains: 'combo', mode: 'insensitive' },
    });
  });

  // --- DOC-04.1 edit (rename + access) ---

  const updateArg = (): { where: unknown; data: Record<string, unknown> } =>
    (prisma.document.update.mock.calls as unknown[][])[0][0] as {
      where: unknown;
      data: Record<string, unknown>;
    };

  const asOwner = () =>
    currentUser.resolve.mockResolvedValue({
      id: 'user-1',
      role: 'SALES_MANAGER',
    });

  it('lets the owner rename and replace access, deduping ids', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue({
      id: 'doc-1',
      uploaderId: 'user-1',
    });

    await service.update('doc-1', {
      title: 'Renamed',
      userIds: ['u2', 'u2', 'u3'],
    });

    expect(updateArg().where).toEqual({ id: 'doc-1' });
    expect(updateArg().data).toEqual({
      title: 'Renamed',
      access: {
        deleteMany: {},
        create: [
          { user: { connect: { id: 'u2' } } },
          { user: { connect: { id: 'u3' } } },
        ],
      },
    });
    // The scope predicate must gate the read (excludes deleted + cross-scope rows).
    expect((prisma.document.findFirst.mock.calls as unknown[][])[0][0]).toEqual(
      {
        where: {
          AND: [
            {
              deletedAt: null,
              OR: [
                { uploaderId: 'user-1' },
                { access: { some: { userId: 'user-1' } } },
              ],
            },
            { id: 'doc-1' },
          ],
        },
        select: { id: true, uploaderId: true },
      },
    );
  });

  it('touches access only when userIds is provided (title-only edit)', async () => {
    asOwner();
    await service.update('doc-1', { title: 'Just a rename' });
    expect(updateArg().data).toEqual({ title: 'Just a rename' });
  });

  it('forbids a view-only grantee (not the owner) from editing', async () => {
    asOwner(); // caller is user-1…
    prisma.document.findFirst.mockResolvedValue({
      id: 'doc-1',
      uploaderId: 'someone-else', // …but not the owner
    });

    await expect(
      service.update('doc-1', { title: 'Hijack' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.document.update).not.toHaveBeenCalled();
  });

  it('404s (never edits) a document the caller cannot see, incl. deleted or foreign', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue(null);

    await expect(
      service.update('doc-1', { title: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.document.update).not.toHaveBeenCalled();
  });

  it('lets a SUPERADMIN edit any document they can see', async () => {
    currentUser.resolve.mockResolvedValue({ id: 'admin', role: 'SUPERADMIN' });
    prisma.document.findFirst.mockResolvedValue({
      id: 'doc-1',
      uploaderId: 'someone-else',
    });

    await service.update('doc-1', { title: 'Admin edit' });
    expect(prisma.document.update).toHaveBeenCalled();
  });

  it('rejects a non-existent user in the access set with a clear 400', async () => {
    asOwner();
    prisma.document.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('fk', {
        code: 'P2003',
        clientVersion: 'x',
      }),
    );

    await expect(
      service.update('doc-1', { userIds: ['ghost'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('findById scopes the read and 404s an out-of-scope id', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue(null);
    await expect(service.findById('doc-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  // --- DOC-05.1 delete (hard delete: row + stored file) ---

  const scopedRow = (uploaderId: string) => ({
    id: 'doc-1',
    uploaderId,
    storageKey: 'documents/uuid/combo.png',
  });

  it('lets the owner delete: removes the file then the row, returns the id', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue(scopedRow('user-1'));

    const result = await service.remove('doc-1');

    expect(result).toEqual({ id: 'doc-1' });
    // AC3: the physical object is removed, keyed off the scoped row's storageKey.
    expect(storage.delete).toHaveBeenCalledWith('documents/uuid/combo.png');
    expect(prisma.document.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['doc-1'] } },
    });
    // Storage-first so a failed row delete stays retryable (the key lives on the row).
    expect(storage.delete.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.document.deleteMany.mock.invocationCallOrder[0],
    );
    // The scope predicate gates the read (excludes deleted + cross-scope rows).
    expect((prisma.document.findFirst.mock.calls as unknown[][])[0][0]).toEqual(
      {
        where: {
          AND: [
            {
              deletedAt: null,
              OR: [
                { uploaderId: 'user-1' },
                { access: { some: { userId: 'user-1' } } },
              ],
            },
            { id: 'doc-1' },
          ],
        },
        select: { id: true, uploaderId: true, storageKey: true },
      },
    );
  });

  it('lets a SUPERADMIN delete any document they can see', async () => {
    currentUser.resolve.mockResolvedValue({ id: 'admin', role: 'SUPERADMIN' });
    prisma.document.findFirst.mockResolvedValue(scopedRow('someone-else'));

    await service.remove('doc-1');
    expect(prisma.document.deleteMany).toHaveBeenCalled();
  });

  it('forbids a view-only grantee from deleting (no file or row touched)', async () => {
    asOwner(); // caller is user-1…
    prisma.document.findFirst.mockResolvedValue(scopedRow('someone-else'));

    await expect(service.remove('doc-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(storage.delete).not.toHaveBeenCalled();
    expect(prisma.document.deleteMany).not.toHaveBeenCalled();
  });

  it('404s a document the caller cannot see (incl. deleted/foreign) and deletes nothing', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue(null);

    await expect(service.remove('doc-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(storage.delete).not.toHaveBeenCalled();
    expect(prisma.document.deleteMany).not.toHaveBeenCalled();
  });

  it('does not remove the row when storage deletion fails (keeps the delete retryable)', async () => {
    asOwner();
    prisma.document.findFirst.mockResolvedValue(scopedRow('user-1'));
    storage.delete.mockRejectedValue(new Error('storage down'));

    await expect(service.remove('doc-1')).rejects.toThrow('storage down');
    expect(prisma.document.deleteMany).not.toHaveBeenCalled();
  });

  // --- DOC-08.1 bulk delete (per-item, deletable = owner/SUPERADMIN) ---

  const bulkFindArg = (): { where: { AND: Record<string, unknown>[] } } =>
    (prisma.document.findMany.mock.calls as unknown[][])[0][0] as {
      where: { AND: Record<string, unknown>[] };
    };
  const deleteManyArg = (): { where: { id: { in: string[] } } } =>
    (prisma.document.deleteMany.mock.calls as unknown[][])[0][0] as {
      where: { id: { in: string[] } };
    };

  it('bulk-deletes only the deletable ids: storage first, then one deleteMany', async () => {
    asOwner();
    prisma.document.findMany.mockResolvedValue([
      { id: 'a', storageKey: 'documents/a/x.png' },
      { id: 'b', storageKey: 'documents/b/y.pdf' },
    ]);

    const result = await service.bulkDelete({ ids: ['a', 'b'] });

    // Deletable predicate for a non-admin is owner-only (a view grant is not enough).
    expect(bulkFindArg().where.AND[0]).toEqual({
      deletedAt: null,
      uploaderId: 'user-1',
    });
    expect(bulkFindArg().where.AND[1]).toEqual({ id: { in: ['a', 'b'] } });
    expect(storage.delete).toHaveBeenCalledWith('documents/a/x.png');
    expect(storage.delete).toHaveBeenCalledWith('documents/b/y.pdf');
    expect(deleteManyArg().where).toEqual({ id: { in: ['a', 'b'] } });
    expect(result.summary).toEqual({ total: 2, success: 2, failed: 0 });
    expect(result.results.every((r) => r.status === 'success')).toBe(true);
  });

  it('reports ids the caller may not delete as failed and never touches them', async () => {
    asOwner();
    // Only 'a' comes back from the scoped query; 'foreign' is not deletable by user-1.
    prisma.document.findMany.mockResolvedValue([
      { id: 'a', storageKey: 'documents/a/x.png' },
    ]);

    const result = await service.bulkDelete({ ids: ['a', 'foreign'] });

    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith('documents/a/x.png');
    expect(deleteManyArg().where).toEqual({ id: { in: ['a'] } });
    expect(result.summary).toEqual({ total: 2, success: 1, failed: 1 });
    expect(result.results).toEqual([
      { id: 'a', status: 'success' },
      {
        id: 'foreign',
        status: 'failed',
        reason: 'Document not found or not permitted to delete.',
      },
    ]);
  });

  it('de-duplicates the requested ids before acting', async () => {
    asOwner();
    prisma.document.findMany.mockResolvedValue([
      { id: 'a', storageKey: 'documents/a/x.png' },
    ]);

    const result = await service.bulkDelete({ ids: ['a', 'a', 'a'] });
    expect(bulkFindArg().where.AND[1]).toEqual({ id: { in: ['a'] } });
    expect(result.summary.total).toBe(1);
  });

  it('deletes nothing when no requested id is deletable (all failed)', async () => {
    asOwner();
    prisma.document.findMany.mockResolvedValue([]);

    const result = await service.bulkDelete({ ids: ['x', 'y'] });
    expect(storage.delete).not.toHaveBeenCalled();
    expect(prisma.document.deleteMany).not.toHaveBeenCalled();
    expect(result.summary).toEqual({ total: 2, success: 0, failed: 2 });
  });

  it('lets a SUPERADMIN bulk-delete any document (deletable = not-deleted, any owner)', async () => {
    currentUser.resolve.mockResolvedValue({ id: 'admin', role: 'SUPERADMIN' });
    prisma.document.findMany.mockResolvedValue([
      { id: 'a', storageKey: 'documents/a/x.png' },
    ]);

    await service.bulkDelete({ ids: ['a'] });
    expect(bulkFindArg().where.AND[0]).toEqual({ deletedAt: null });
  });

  it('never returns storageKey in the bulk response', async () => {
    asOwner();
    prisma.document.findMany.mockResolvedValue([
      { id: 'a', storageKey: 'documents/a/secret.png' },
    ]);
    const result = await service.bulkDelete({ ids: ['a'] });
    expect(JSON.stringify(result)).not.toContain('storageKey');
    expect(JSON.stringify(result)).not.toContain('documents/a/secret.png');
  });

  describe('history (AUD-01)', () => {
    const events = () =>
      (
        tx.auditEvent.createMany.mock.calls as [
          { data: Record<string, unknown>[] },
        ][]
      )
        .map(([arg]) => arg.data)
        .flat();

    it('records an upload with what was stored and who may see it — never the storage key', async () => {
      await service.create(file(), dto({ userIds: ['user-2'] }));

      expect(events()).toEqual([
        expect.objectContaining({
          entityType: 'DOCUMENT',
          entityId: 'doc-1',
          leadId: null,
          action: 'CREATED',
          actorId: 'user-1',
          source: 'documents.upload',
          after: {
            title: 'Product Images',
            fileName: 'combo.png',
            category: null,
            sizeBytes: 5,
            contentType: 'image/png',
            uploaderId: 'user-1',
            accessUserIds: ['user-2'],
          },
        }),
      ]);
      expect(JSON.stringify(events())).not.toContain('documents/uuid');
    });

    it('records nothing, and removes the stored file, when the upload’s write fails', async () => {
      prisma.document.create.mockRejectedValue(new Error('write failed'));

      await expect(service.create(file(), dto())).rejects.toThrow(
        'write failed',
      );
      expect(tx.auditEvent.createMany).not.toHaveBeenCalled();
      expect(storage.delete).toHaveBeenCalledWith('documents/uuid/combo.png');
    });

    it('records an access change as PERMISSIONS_CHANGED and a rename as UPDATED, under a row lock', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: 'doc-1',
        uploaderId: 'user-1',
      });
      prisma.document.update.mockResolvedValue({
        ...storedRow,
        title: 'Renamed',
        access: [{ user: { id: 'user-3', name: 'Agent Three' } }],
      });

      await service.update('doc-1', { title: 'Renamed', userIds: ['user-3'] });

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(events()).toEqual([
        expect.objectContaining({
          action: 'PERMISSIONS_CHANGED',
          source: 'documents.update',
          before: { accessUserIds: ['user-2'] },
          after: { accessUserIds: ['user-3'] },
        }),
        expect.objectContaining({
          action: 'UPDATED',
          before: { title: 'Product Images' },
          after: { title: 'Renamed' },
        }),
      ]);
    });

    it('records each deleted document as it stood, and none a concurrent delete already took', async () => {
      prisma.document.findMany.mockResolvedValue([
        { id: 'a', storageKey: 'documents/a/x.png' },
        { id: 'b', storageKey: 'documents/b/y.pdf' },
      ]);
      // 'b' vanished between the scoped read and the locked re-read.
      tx.document.findMany.mockResolvedValue([{ ...storedRow, id: 'a' }]);

      await service.bulkDelete({ ids: ['a', 'b'] });

      expect(prisma.document.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['a'] } },
      });
      expect(events()).toEqual([
        expect.objectContaining({
          entityId: 'a',
          action: 'DELETED',
          source: 'documents.bulk-delete',
          before: expect.objectContaining({
            title: 'Product Images',
          }) as unknown,
        }),
      ]);
    });

    it('records nothing when the document is not the caller’s to delete', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: 'doc-1',
        uploaderId: 'someone-else',
        storageKey: 'documents/uuid/combo.png',
      });

      await expect(service.remove('doc-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(tx.auditEvent.createMany).not.toHaveBeenCalled();
    });
  });
});

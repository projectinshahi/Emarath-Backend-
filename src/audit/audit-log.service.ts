import { BadRequestException, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { Prisma, UserRole } from '../generated/prisma/client';
import type { CurrentUser } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { AUDIT_ENTITY_TYPES } from './audit-events';
import {
  AUDIT_EVENT_SELECT,
  toAuditEventResponse,
} from './dto/audit-event.dto';
import {
  AuditLogFilterOptions,
  AuditLogFiltersDto,
  AuditLogListResponse,
  AuditLogRow,
  ListAuditLogDto,
} from './dto/audit-log.dto';
import { csvCell } from '../leads/export/leads-export.columns';

/** Newest first; `id` breaks ties so a row never repeats or vanishes between pages. */
const ORDER_BY: Prisma.AuditEventOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

const AUDIT_LOG_SELECT = {
  ...AUDIT_EVENT_SELECT,
  actor: { select: { name: true } },
} satisfies Prisma.AuditEventSelect;

type AuditLogDbRow = Prisma.AuditEventGetPayload<{
  select: typeof AUDIT_LOG_SELECT;
}>;

const EXPORT_BATCH_SIZE = 1000;
/** The cap every export here has. */
const MAX_EXPORT_ROWS = 100_000;

const json = (value: Prisma.JsonValue | null): string =>
  value === null ? '' : JSON.stringify(value);

/** The export's columns: the listing's row, values already redacted. */
const EXPORT_COLUMNS: {
  header: string;
  value: (row: AuditLogRow) => string;
}[] = [
  { header: 'Time (UTC)', value: (row) => row.createdAt },
  { header: 'User', value: (row) => row.actorName ?? row.actorType },
  { header: 'Action', value: (row) => row.action },
  { header: 'Record type', value: (row) => row.entityType },
  { header: 'Record', value: (row) => row.entityLabel ?? '' },
  { header: 'Record ID', value: (row) => row.entityId },
  { header: 'Source', value: (row) => row.source },
  { header: 'Before', value: (row) => json(row.before) },
  { header: 'After', value: (row) => json(row.after) },
  { header: 'Details', value: (row) => json(row.metadata) },
];

/** The user filter lists the staff directory, which is small; this only bounds the read. */
const ACTOR_OPTION_LIMIT = 1000;

export const HIDDEN = '[hidden]';

/**
 * Values the log never shows, whatever event holds them: credentials and their hashes, tokens
 * and secrets, storage paths (avatar and document keys), email addresses — a staff member's or a
 * customer's — and the free text a search or a field condition carried.
 */
const SENSITIVE_KEY =
  /password|hash|token|secret|storagekey|avatarkey|email|^search$|^conditions$/i;
const EMAIL = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[a-z]{2,}/gi;
const BCRYPT = /^\$2[aby]\$\d{2}\$/;

/**
 * A recorded value as the log may show it. Applied at every depth, by key and by content, so an
 * address inside a note or a custom field is masked as surely as an `email` field is hidden.
 */
export function redactAuditValue(
  value: Prisma.JsonValue | null,
): Prisma.JsonValue | null {
  if (typeof value === 'string') {
    return BCRYPT.test(value) ? HIDDEN : value.replace(EMAIL, HIDDEN);
  }
  if (Array.isArray(value)) return value.map((item) => redactAuditValue(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEY.test(key) ? HIDDEN : redactAuditValue(item ?? null),
      ]),
    );
  }
  return value;
}

/**
 * The administrator's audit log (AUD-02), read only. Every event the system records, for the
 * Super Admin — who already reaches every lead, order and setting, so no record is shown here
 * that its own screen would refuse. Nothing here writes: the log is written only by the change
 * that caused each event (ADR-0083).
 */
@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    query: ListAuditLogDto,
    viewer: CurrentUser,
  ): Promise<AuditLogListResponse> {
    const where = await this.filterWhere(query, viewer);
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.auditEvent.findMany({
        where,
        select: AUDIT_LOG_SELECT,
        orderBy: ORDER_BY,
        skip: (query.page - 1) * query.size,
        take: query.size,
      }),
      this.prisma.auditEvent.count({ where }),
    ]);

    const labels = await this.entityLabels(rows);
    return { rows: rows.map((row) => toAuditLogRow(row, labels)), total };
  }

  /**
   * The filtered log as CSV, newest first, streamed in batches up to `MAX_EXPORT_ROWS` (spec §8.4).
   * It reads exactly what the listing reads (`filterWhere`) and redacts it the same way. Pages
   * go by keyset, not offset: events recorded while the file streams, this export's own event
   * included, sort above the first row, so no page shifts and no row repeats.
   */
  async exportCsv(
    query: AuditLogFiltersDto,
    viewer: CurrentUser,
    res: Response,
  ): Promise<number> {
    const where = await this.filterWhere(query, viewer);
    const page = (after?: { createdAt: Date; id: string }) =>
      this.prisma.auditEvent.findMany({
        where: after
          ? {
              AND: [
                where,
                {
                  OR: [
                    { createdAt: { lt: after.createdAt } },
                    { createdAt: after.createdAt, id: { lt: after.id } },
                  ],
                },
              ],
            }
          : where,
        select: AUDIT_LOG_SELECT,
        orderBy: ORDER_BY,
        take: EXPORT_BATCH_SIZE,
      });
    let rows = await page();

    res
      .status(200)
      .setHeader('Content-Type', 'text/csv; charset=utf-8')
      .setHeader(
        'Content-Disposition',
        `attachment; filename="${exportFilename()}"`,
      );
    let exported = 0;
    try {
      // A BOM so Excel opens the UTF-8 content (Arabic names) without mojibake.
      res.write(
        '\uFEFF' +
          EXPORT_COLUMNS.map((column) => csvCell(column.header)).join(',') +
          '\r\n',
      );
      while (rows.length > 0) {
        const labels = await this.entityLabels(rows);
        res.write(
          rows
            .map((row) => toAuditLogRow(row, labels))
            .map(
              (row) =>
                EXPORT_COLUMNS.map((column) => csvCell(column.value(row))).join(
                  ',',
                ) + '\r\n',
            )
            .join(''),
        );
        exported += rows.length;
        if (rows.length < EXPORT_BATCH_SIZE || exported >= MAX_EXPORT_ROWS) {
          break;
        }
        const last = rows[rows.length - 1];
        rows = await page({ createdAt: last.createdAt, id: last.id });
      }
    } catch (error) {
      // The headers are out, so the status can't change: abort the connection so the browser
      // fails the download instead of saving a truncated file.
      res.destroy(error instanceof Error ? error : undefined);
      throw error;
    }
    res.end();
    return exported;
  }

  /**
   * The events a viewer may read under these filters: the listing and the export both read
   * through here, so a file never holds an event the screen would not show.
   */
  private async filterWhere(
    query: AuditLogFiltersDto,
    viewer: CurrentUser,
  ): Promise<Prisma.AuditEventWhereInput> {
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;
    if (from && to && from >= to) {
      throw new BadRequestException('The end must be after the start.');
    }
    // The (entity_type, entity_id) index serves one record's history; an id alone would scan.
    if (query.entityId && !query.entityType) {
      throw new BadRequestException('Choose the record type with the record.');
    }

    // ponytail: newest-first over the whole table sorts every match (only actor and type have
    // an index that leads with them); add an index on created_at once the log reaches millions.
    return {
      entityType: query.entityType,
      entityId: query.entityId,
      actorId: query.actorId,
      ...(from || to ? { createdAt: { gte: from, lt: to } } : {}),
      ...(await this.hiddenLeadEvents(viewer)),
    };
  }

  /**
   * D8 (owner decision 2026-11-07): MIS sees no event of a lead in a pipeline closed to it, so the
   * log never shows what the Leads screens hide. `lead_id` has no relation to `leads`, so the
   * closed pipelines' leads are read first; with no closed pipeline (the usual case) nothing is
   * read. Events tied to no lead (people, roles, settings, sign-ins) stay visible.
   * ponytail: one id per hidden lead in the query; a relation or a raw sub-select if a closed
   * pipeline ever holds tens of thousands of leads.
   */
  private async hiddenLeadEvents(
    viewer: CurrentUser,
  ): Promise<Prisma.AuditEventWhereInput> {
    if (viewer.role !== UserRole.MIS || !viewer.deniedPipelines?.length) {
      return {};
    }
    const hidden = await this.prisma.lead.findMany({
      where: { pipeline: { in: [...viewer.deniedPipelines] } },
      select: { id: true },
    });
    if (hidden.length === 0) return {};
    // NULL-safe: `NOT IN` alone would also drop every event tied to no lead.
    return {
      OR: [
        { leadId: null },
        { leadId: { notIn: hidden.map((lead) => lead.id) } },
      ],
    };
  }

  async filterOptions(): Promise<AuditLogFilterOptions> {
    const actors = await this.prisma.user.findMany({
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: ACTOR_OPTION_LIMIT,
    });
    return { entityTypes: AUDIT_ENTITY_TYPES, actors };
  }

  /**
   * What each record on the page is called, read in one query per kind: a person's or role's
   * name, a lead's, an order's number, a configuration record's name. An activity, note or
   * email has no name of its own and reads as its lead. A record since deleted has no label;
   * its event still says what it was.
   */
  private async entityLabels(
    rows: { entityType: string; entityId: string; leadId: string | null }[],
  ): Promise<Map<string, string>> {
    const idsOf = (type: string) => [
      ...new Set(
        rows
          .filter((row) => row.entityType === type)
          .map((row) => row.entityId),
      ),
    ];
    const leadIds = [
      ...new Set([
        ...idsOf('LEAD'),
        ...rows.flatMap((row) => (row.leadId ? [row.leadId] : [])),
      ]),
    ];
    const read = <T>(ids: string[], query: (ids: string[]) => Promise<T[]>) =>
      ids.length > 0 ? query(ids) : Promise.resolve([] as T[]);
    const named = { id: true, name: true } as const;

    const [
      users,
      roles,
      pipelines,
      integrations,
      documents,
      orders,
      leads,
      stages,
      forms,
      fields,
      sources,
      rules,
      tags,
      categories,
      templates,
    ] = await Promise.all([
      read(idsOf('USER'), (ids) =>
        this.prisma.user.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('ROLE'), (ids) =>
        this.prisma.role.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('PIPELINE'), (ids) =>
        this.prisma.pipeline.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('INTEGRATION'), (ids) =>
        this.prisma.integration.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('DOCUMENT'), (ids) =>
        this.prisma.document.findMany({
          where: { id: { in: ids } },
          select: { id: true, title: true },
        }),
      ),
      read(idsOf('LOGISTICS_ORDER'), (ids) =>
        this.prisma.logisticsOrder.findMany({
          where: { id: { in: ids } },
          select: { id: true, orderNumber: true },
        }),
      ),
      read(leadIds, (ids) =>
        this.prisma.lead.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('STAGE'), (ids) =>
        this.prisma.stage.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('LEAD_FORM'), (ids) =>
        this.prisma.leadForm.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('CUSTOM_FIELD'), (ids) =>
        this.prisma.leadCustomField.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('LEAD_SOURCE'), (ids) =>
        this.prisma.leadSource.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('ASSIGNMENT_RULE'), (ids) =>
        this.prisma.assignmentRule.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('TAG'), (ids) =>
        this.prisma.tag.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('CATEGORY'), (ids) =>
        this.prisma.category.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
      read(idsOf('MESSAGE_TEMPLATE'), (ids) =>
        this.prisma.messageTemplate.findMany({
          where: { id: { in: ids } },
          select: named,
        }),
      ),
    ]);

    const labels = new Map<string, string>();
    for (const [type, list] of [
      ['USER', users],
      ['ROLE', roles],
      ['PIPELINE', pipelines],
      ['INTEGRATION', integrations],
      ['LEAD', leads],
      ['STAGE', stages],
      ['LEAD_FORM', forms],
      ['CUSTOM_FIELD', fields],
      ['LEAD_SOURCE', sources],
      ['ASSIGNMENT_RULE', rules],
      ['TAG', tags],
      ['CATEGORY', categories],
      ['MESSAGE_TEMPLATE', templates],
    ] as const) {
      for (const item of list) labels.set(`${type}:${item.id}`, item.name);
    }
    for (const item of documents) labels.set(`DOCUMENT:${item.id}`, item.title);
    for (const item of orders) {
      labels.set(`LOGISTICS_ORDER:${item.id}`, `#${item.orderNumber}`);
    }
    return labels;
  }
}

function toAuditLogRow(
  row: AuditLogDbRow,
  labels: Map<string, string>,
): AuditLogRow {
  const { actor, ...event } = row;
  return {
    ...toAuditEventResponse(event),
    before: redactAuditValue(event.before),
    after: redactAuditValue(event.after),
    metadata: redactAuditValue(event.metadata),
    actorName: actor?.name ?? null,
    entityLabel:
      labels.get(`${event.entityType}:${event.entityId}`) ??
      (event.leadId ? (labels.get(`LEAD:${event.leadId}`) ?? null) : null),
  };
}

/** A timestamped, download-safe name: `audit-log-YYYYMMDD-HHmmss.csv` (UTC, as the times inside). */
function exportFilename(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `audit-log-${stamp}.csv`;
}

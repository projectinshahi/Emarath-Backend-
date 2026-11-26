import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { CurrentUserService } from '../auth/current-user';
import { PrismaService } from '../prisma/prisma.service';
import { recordAfterEffect } from '../audit/audit-events';
import { leadScopeWhere } from '../leads/lead-scope';
import { assertMayChangeLead } from '../pipelines/pipeline-access';
import { OUT_OF_SCOPE_REASON } from '../leads/bulk/dto/bulk-actions.dto';
import {
  DoubleTickClient,
  type DoubleTickMessageStatus,
  type DoubleTickTemplate,
} from './doubletick.client';
import type {
  SendLeadWhatsappDto,
  WhatsappChannelResponse,
  WhatsappMessageItem,
  WhatsappTemplateItem,
  WhatsappTemplatesResponse,
} from './dto/whatsapp.dto';

/** Claimed, DoubleTick's answer not yet known. Settled through Get Message Status. */
export const PENDING = 'PENDING';
/** Statuses that mean DoubleTick accepted the message — the ones that count an attempt. */
export const ACCEPTED_STATUSES = ['ENQUEUED', 'SENT', 'DELIVERED', 'READ'];

/**
 * How long a claimed message DoubleTick says it has never heard of stays PENDING rather than
 * FAILED. A send whose answer was lost may still be in flight at DoubleTick for a while after our
 * own timeout; failing it too early would invite a resend, i.e. a duplicate message. Five minutes
 * is a deliberate margin over the 15 s send timeout — tune it here.
 */
export const NOT_FOUND_GRACE_MS = 5 * 60_000;

const MEDIA_HEADERS = ['IMAGE', 'VIDEO', 'DOCUMENT'];

const MESSAGE_SELECT = {
  id: true,
  leadId: true,
  providerMessageId: true,
  dtMessageId: true,
  createdAt: true,
  templateName: true,
  templateLanguage: true,
  content: true,
  status: true,
  failureReason: true,
  sentById: true,
  sentBy: { select: { name: true } },
} satisfies Prisma.WhatsappMessageSelect;
type MessageRow = Prisma.WhatsappMessageGetPayload<{
  select: typeof MESSAGE_SELECT;
}>;

/** Digits only: Emarath stores phones as dial digits with no "+", DoubleTick varies by event. */
export const phoneDigits = (phone: string): string => phone.replace(/\D/g, '');

/**
 * The furthest step of a Get Message Status timeline, as a Whatsapp Log status. A message
 * DoubleTick knows but has not sent yet is ENQUEUED.
 */
export function statusFromTimeline(t: DoubleTickMessageStatus): string {
  if (t.failedAt) return 'FAILED';
  if (t.readAt) return 'READ';
  if (t.deliveredAt) return 'DELIVERED';
  if (t.sentAt) return 'SENT';
  return 'ENQUEUED';
}

/** A template as the composer needs it, and whether Emarath can send it today. */
export function toTemplateItem(t: DoubleTickTemplate): WhatsappTemplateItem {
  const header = t.components.find((c) => c.type === 'HEADER');
  const body = t.components.find((c) => c.type === 'BODY');
  const headerFormat = header?.format ?? null;
  const needsMedia =
    headerFormat !== null && MEDIA_HEADERS.includes(headerFormat);
  const bodyVariables = body?.variables?.length ?? 0;
  const headerVariables =
    headerFormat === 'TEXT' ? (header?.variables?.length ?? 0) : 0;
  return {
    name: t.name,
    language: t.language,
    category: t.category,
    headerFormat,
    body: body?.text ?? '',
    // ponytail: templates with placeholders are listed but not sendable (1 of 151 today);
    // add value inputs once a reference for that UI exists.
    sendable:
      bodyVariables === 0 &&
      headerVariables === 0 &&
      (!needsMedia || Boolean(header?.variables?.[0]?.mediaUrl)),
  };
}

/**
 * WhatsApp through DoubleTick (DoubleTick integration S1/S2): the channel check, the approved
 * templates, and sending one template from a lead. Leads, activities and the composer reach
 * DoubleTick only through here, never the client directly.
 *
 * A send is claim → call → settle, and its answer is always the message's row (HTTP 200):
 * - The row is written PENDING before DoubleTick is called, keyed by the composer's UUID, which
 *   is also DoubleTick's `messageId`.
 * - DoubleTick's answer then decides it: accepted (ENQUEUED/SENT) counts one attempt on the lead
 *   (client 6.4) and is audited; refused (its FAILED entry or a 4xx) is FAILED with the reason and
 *   counts nothing; no answer, a 5xx or an unreadable answer leaves it PENDING.
 * - A PENDING message is never sent again. The same id again asks Get Message Status instead:
 *   found → accepted (counted then, once); not found → FAILED, but only after NOT_FOUND_GRACE_MS.
 * - One unconfirmed message per lead: while a lead has a PENDING message, a send with any other
 *   id settles that one first and, unless it turns out FAILED, answers with it and sends nothing.
 *   So a reopened composer, a second tab or a colleague cannot duplicate an unconfirmed message.
 *   The claim is made under the lead's row lock, so two such sends cannot both pass the check.
 * The counter moves only on a row's PENDING → accepted transition, so it can never count twice.
 */
@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly doubleTick: DoubleTickClient,
  ) {}

  /** The configured channel as DoubleTick reports it (admin check; read-only). */
  async channel(): Promise<WhatsappChannelResponse> {
    if (!this.doubleTick.enabled) {
      return { enabled: false, wabaNumber: null, channel: null };
    }
    return {
      enabled: true,
      wabaNumber: this.doubleTick.wabaNumber,
      channel: await this.doubleTick.getChannel(),
    };
  }

  /** The approved templates of the configured number, for the composer. */
  async templates(): Promise<WhatsappTemplatesResponse> {
    if (!this.doubleTick.enabled) return { enabled: false, templates: [] };
    const templates = await this.doubleTick.listTemplates();
    return {
      enabled: true,
      templates: templates
        .filter((t) => t.status === 'APPROVED')
        .map(toTemplateItem)
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /** The lead's Whatsapp Log, newest first; scoped like the lead itself. */
  async messages(leadId: string): Promise<WhatsappMessageItem[]> {
    const user = await this.currentUser.resolve();
    const lead = await this.prisma.lead.findFirst({
      where: { AND: [leadScopeWhere(user), { id: leadId }] },
      select: { id: true },
    });
    if (!lead) throw new NotFoundException(OUT_OF_SCOPE_REASON);
    const rows = await this.prisma.whatsappMessage.findMany({
      where: { leadId },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: MESSAGE_SELECT,
    });
    return rows.map(toItem);
  }

  async send(
    leadId: string,
    dto: SendLeadWhatsappDto,
  ): Promise<WhatsappMessageItem> {
    const user = await this.currentUser.resolve();
    const lead = await this.prisma.lead.findFirst({
      where: { AND: [leadScopeWhere(user), { id: leadId }] },
      select: {
        id: true,
        pipeline: true,
        primaryPhone: true,
        secondaryPhone: true,
      },
    });
    if (!lead) throw new NotFoundException(OUT_OF_SCOPE_REASON);
    assertMayChangeLead(user, lead);

    // A retry of a send already claimed: settle it, never send again.
    const existing = await this.prisma.whatsappMessage.findUnique({
      where: { providerMessageId: dto.messageId },
      select: MESSAGE_SELECT,
    });
    if (existing) {
      if (existing.leadId !== leadId) {
        throw new ConflictException('This message id belongs to another lead.');
      }
      return toItem(await this.settle(existing));
    }

    // Only the lead's own numbers: Emarath is not a gateway to arbitrary recipients.
    const to = phoneDigits(dto.to);
    const own = [lead.primaryPhone, lead.secondaryPhone]
      .filter((p): p is string => Boolean(p))
      .map(phoneDigits);
    if (!to || !own.includes(to)) {
      throw new BadRequestException(
        "WhatsApp messages can only be sent to the lead's own phone numbers.",
      );
    }

    // One unconfirmed message per lead: settle it before anything new is sent.
    const open = await this.openMessage(this.prisma, leadId);
    if (open) {
      const settled = await this.settle(open);
      if (settled.status !== 'FAILED') return toItem(settled);
    }

    const from = this.doubleTick.wabaNumber;
    const templates = await this.doubleTick.listTemplates(); // 503 while off
    const template = templates.find(
      (t) =>
        t.name === dto.templateName &&
        t.language === dto.language &&
        t.status === 'APPROVED',
    );
    if (!template || !from) {
      throw new BadRequestException(
        'That template is not an approved template of the Emarath WhatsApp number.',
      );
    }
    const item = toTemplateItem(template);
    if (!item.sendable) {
      throw new BadRequestException(
        'That template needs values Emarath cannot fill yet. Choose another template.',
      );
    }
    const header = template.components.find((c) => c.type === 'HEADER');
    const media =
      header?.format && MEDIA_HEADERS.includes(header.format)
        ? {
            type: header.format,
            mediaUrl: header.variables?.[0]?.mediaUrl ?? '',
          }
        : undefined;

    let claim: { row: MessageRow; claimed: boolean };
    try {
      claim = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM leads WHERE id = ${leadId}::uuid FOR UPDATE`;
        // Another send to this lead claimed while this one was checking: it owns the lead now.
        const raced = await this.openMessage(tx, leadId);
        if (raced) return { row: raced, claimed: false };
        const row = await tx.whatsappMessage.create({
          data: {
            leadId,
            providerMessageId: dto.messageId,
            fromNumber: from,
            toNumber: to,
            templateName: template.name,
            templateLanguage: template.language,
            content: item.body || null,
            status: PENDING,
            sentById: user.id,
          },
          select: MESSAGE_SELECT,
        });
        return { row, claimed: true };
      });
    } catch (error) {
      // The same id raced itself: the request that wrote it owns the send.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const row = await this.prisma.whatsappMessage.findUnique({
          where: { providerMessageId: dto.messageId },
          select: MESSAGE_SELECT,
        });
        if (row && row.leadId === leadId) return toItem(row);
      }
      throw error;
    }
    if (!claim.claimed) return toItem(claim.row);

    const outcome = await this.doubleTick.sendTemplate({
      to: `+${to}`,
      messageId: dto.messageId,
      templateName: template.name,
      language: template.language,
      header: media,
    });
    if (outcome.kind === 'accepted') {
      return toItem(
        await this.accept(claim.row, outcome.status, outcome.messageId),
      );
    }
    if (outcome.kind === 'failed') {
      return toItem(await this.fail(claim.row, outcome.reason));
    }
    // Unknown: left PENDING; the same id again, or the next send to this lead, settles it.
    return toItem(claim.row);
  }

  /** The lead's newest PENDING message, if any. */
  private openMessage(
    client: Prisma.TransactionClient,
    leadId: string,
  ): Promise<MessageRow | null> {
    return client.whatsappMessage.findFirst({
      where: { leadId, status: PENDING },
      orderBy: { createdAt: 'desc' },
      select: MESSAGE_SELECT,
    });
  }

  /**
   * A claimed send whose outcome is unknown, settled through Get Message Status. When DoubleTick
   * cannot be asked (off, unreachable, refusing), the row simply stays PENDING.
   */
  private async settle(row: MessageRow): Promise<MessageRow> {
    if (row.status !== PENDING) return row;
    let timeline: DoubleTickMessageStatus | null;
    try {
      timeline = await this.doubleTick.getMessageStatus(
        row.dtMessageId ?? row.providerMessageId,
      );
    } catch (error) {
      if (error instanceof HttpException) {
        this.logger.warn(
          `WhatsApp message ${row.id}: status check failed (${error.getStatus()}); still pending`,
        );
        return row;
      }
      throw error;
    }
    if (!timeline) {
      // Not found: it may still be on its way in, so FAILED only once the grace period is over.
      if (Date.now() - row.createdAt.getTime() < NOT_FOUND_GRACE_MS) return row;
      return this.fail(
        row,
        'DoubleTick has no record of this message, so it was not sent.',
      );
    }
    const status = statusFromTimeline(timeline);
    if (status === 'FAILED') {
      // DoubleTick took it, then could not deliver it: an attempt (client 6.4), then FAILED.
      const accepted = await this.accept(row, 'ENQUEUED', null);
      return this.prisma.whatsappMessage.update({
        where: { id: accepted.id },
        data: {
          status: 'FAILED',
          statusAt: new Date(timeline.failedAt ?? Date.now()),
          failureReason: (timeline.failedReason ?? 'Delivery failed').slice(
            0,
            500,
          ),
        },
        select: MESSAGE_SELECT,
      });
    }
    return this.accept(row, status, null);
  }

  /**
   * PENDING → accepted, the attempt counted and DoubleTick's id kept, in one transaction.
   * Conditional on the row still being PENDING, so two settlements of one message count it once.
   * The audit event follows the transition, in the name of the agent who sent the message.
   */
  private async accept(
    row: MessageRow,
    status: string,
    dtMessageId: string | null,
  ): Promise<MessageRow> {
    const { moved, after } = await this.prisma.$transaction(async (tx) => {
      const update = await tx.whatsappMessage.updateMany({
        where: { id: row.id, status: PENDING },
        data: {
          status,
          statusAt: new Date(),
          ...(dtMessageId ? { dtMessageId } : {}),
        },
      });
      const counted = update.count === 1 && ACCEPTED_STATUSES.includes(status);
      if (counted) {
        await tx.lead.update({
          where: { id: row.leadId },
          data: { whatsappAttempts: { increment: 1 } },
        });
      }
      const after = await tx.whatsappMessage.findUniqueOrThrow({
        where: { id: row.id },
        select: MESSAGE_SELECT,
      });
      return { moved: counted, after };
    });
    if (moved) {
      // Recorded only once DoubleTick has the message. The template, never the number or text.
      await recordAfterEffect(this.prisma, this.logger, {
        entityType: 'LEAD',
        entityId: row.leadId,
        leadId: row.leadId,
        action: 'WHATSAPP_SENT',
        actor: row.sentById
          ? { type: 'USER', id: row.sentById }
          : { type: 'INTEGRATION' },
        source: 'leads.whatsapp',
        metadata: {
          template: row.templateName,
          language: row.templateLanguage,
        },
      });
    }
    return after;
  }

  /** PENDING → FAILED with the reason; a row another settlement already decided is left alone. */
  private async fail(row: MessageRow, reason: string): Promise<MessageRow> {
    await this.prisma.whatsappMessage.updateMany({
      where: { id: row.id, status: PENDING },
      data: {
        status: 'FAILED',
        statusAt: new Date(),
        failureReason: reason.slice(0, 500),
      },
    });
    return this.prisma.whatsappMessage.findUniqueOrThrow({
      where: { id: row.id },
      select: MESSAGE_SELECT,
    });
  }
}

function toItem(row: MessageRow): WhatsappMessageItem {
  return {
    id: row.id,
    providerMessageId: row.providerMessageId,
    sentAt: row.createdAt.toISOString(),
    templateName: row.templateName,
    content: row.content,
    sentBy: row.sentBy?.name ?? null,
    source: 'DoubleTick',
    status: row.status,
    failureReason: row.failureReason,
  };
}

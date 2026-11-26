import {
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import {
  DoubleTickRefusedException,
  type DoubleTickClient,
  type DoubleTickMessageStatus,
  type DoubleTickSendOutcome,
  type DoubleTickTemplate,
} from './doubletick.client';
import {
  NOT_FOUND_GRACE_MS,
  PENDING,
  WhatsappService,
  statusFromTimeline,
  toTemplateItem,
} from './whatsapp.service';

/*
  Sending a template from a lead (DoubleTick S2): claim → call → settle. What must hold:
  - only the lead's own numbers;
  - DoubleTick's answer decides the outcome, never the HTTP status alone (F1);
  - a message whose outcome is unknown is never sent again, by the same id or by any other id
    while it is unconfirmed (F2);
  - "not found" fails a message only after the grace period (F3);
  - the attempt counter moves once, and only when DoubleTick has the message.
*/

const A = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const B = '16fd2706-8baf-433b-82eb-8c7fada847da';
const C = '9b2e3c1a-4d5e-4f60-8a71-b2c3d4e5f607';
const LEAD = {
  id: '11111111-1111-4111-8111-111111111111',
  pipeline: 'Lead Pipeline',
  primaryPhone: '971500000001',
  secondaryPhone: null,
};
const IMAGE_TEMPLATE: DoubleTickTemplate = {
  id: 1,
  name: 'hello_v2',
  language: 'en',
  category: 'MARKETING',
  status: 'APPROVED',
  wabaPhoneNumber: '971564969003',
  components: [
    {
      type: 'HEADER',
      format: 'IMAGE',
      variables: [{ mediaUrl: 'https://cdn.example.test/a.png' }],
    },
    { type: 'BODY', text: 'Hello from Emarath' },
  ],
};
const VARIABLE_TEMPLATE: DoubleTickTemplate = {
  ...IMAGE_TEMPLATE,
  name: 'order_assist',
  components: [
    { type: 'BODY', text: 'Hi {{name}}', variables: [{ name: 'name' }] },
  ],
};
const ACCEPTED: DoubleTickSendOutcome = {
  kind: 'accepted',
  status: 'ENQUEUED',
  messageId: A,
};
const SENT_TIMELINE: DoubleTickMessageStatus = {
  sentAt: '2026-11-19T10:00:01Z',
  deliveredAt: null,
  readAt: null,
  failedAt: null,
  failedReason: null,
};

interface Row {
  id: string;
  leadId: string;
  providerMessageId: string;
  dtMessageId: string | null;
  createdAt: Date;
  status: string;
  failureReason: string | null;
  sentById: string;
  templateName: string;
  templateLanguage: string;
  content: string | null;
  sentBy: { name: string };
}

/** A database just big enough for the service: one lead, its messages, and audit events. */
function setup() {
  const rows: Row[] = [];
  const lead = { ...LEAD, whatsappAttempts: 0 };
  const audits: { action: string }[] = [];
  let seq = 0;
  const copy = (row: Row | undefined) => (row ? { ...row } : null);
  const prisma = {
    lead: {
      findFirst: jest.fn(({ where }: { where: { AND: { id?: string }[] } }) =>
        Promise.resolve(where.AND[1].id === lead.id ? { ...lead } : null),
      ),
      update: jest.fn(() => {
        lead.whatsappAttempts += 1;
        return Promise.resolve({});
      }),
    },
    whatsappMessage: {
      findUnique: jest.fn(
        ({ where }: { where: { providerMessageId: string } }) =>
          Promise.resolve(
            copy(
              rows.find((r) => r.providerMessageId === where.providerMessageId),
            ),
          ),
      ),
      findFirst: jest.fn(
        ({ where }: { where: { leadId: string; status: string } }) =>
          Promise.resolve(
            copy(
              [...rows]
                .reverse()
                .find(
                  (r) => r.leadId === where.leadId && r.status === where.status,
                ),
            ),
          ),
      ),
      findUniqueOrThrow: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(copy(rows.find((r) => r.id === where.id))),
      ),
      create: jest.fn(({ data }: { data: Partial<Row> }) => {
        if (rows.some((r) => r.providerMessageId === data.providerMessageId)) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Unique constraint', {
              code: 'P2002',
              clientVersion: 'test',
            }),
          );
        }
        const row = {
          id: `w${++seq}`,
          dtMessageId: null,
          createdAt: new Date(),
          failureReason: null,
          sentBy: { name: 'Agent' },
          ...data,
        } as Row;
        rows.push(row);
        return Promise.resolve(copy(row));
      }),
      update: jest.fn(
        ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
          const row = rows.find((r) => r.id === where.id)!;
          Object.assign(row, data);
          return Promise.resolve(copy(row));
        },
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string; status: string };
          data: Partial<Row>;
        }) => {
          const row = rows.find(
            (r) => r.id === where.id && r.status === where.status,
          );
          if (row) Object.assign(row, data);
          return Promise.resolve({ count: row ? 1 : 0 });
        },
      ),
    },
    auditEvent: {
      createMany: jest.fn(({ data }: { data: { action: string }[] }) => {
        audits.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prisma),
  );
  const doubleTick = {
    enabled: true,
    wabaNumber: '971564969003',
    listTemplates: jest
      .fn()
      .mockResolvedValue([IMAGE_TEMPLATE, VARIABLE_TEMPLATE]),
    sendTemplate: jest.fn().mockResolvedValue(ACCEPTED),
    getMessageStatus: jest.fn().mockResolvedValue(SENT_TIMELINE),
  };
  const currentUser = {
    resolve: jest
      .fn()
      .mockResolvedValue({ id: 'u1', role: UserRole.SALES_AGENT }),
  };
  const service = new WhatsappService(
    prisma as unknown as PrismaService,
    currentUser,
    doubleTick as unknown as DoubleTickClient,
  );
  /** Ages the message claimed under `id` past (or within) the grace period. */
  const age = (id: string, ms: number) => {
    rows.find((r) => r.providerMessageId === id)!.createdAt = new Date(
      Date.now() - ms,
    );
  };
  return {
    service,
    prisma,
    doubleTick,
    rows,
    age,
    audits,
    attempts: () => lead.whatsappAttempts,
  };
}

const send = (messageId = A, over: Record<string, string> = {}) => ({
  messageId,
  templateName: 'hello_v2',
  language: 'en',
  to: '+971 500000001',
  ...over,
});
const unknown: DoubleTickSendOutcome = { kind: 'unknown', why: 'no answer' };

describe('WhatsappService.send', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('claims, sends an approved template with its header media, and on ENQUEUED counts one attempt and audits it', async () => {
    const t = setup();
    const item = await t.service.send(LEAD.id, send());
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledWith({
      to: '+971500000001',
      messageId: A,
      templateName: 'hello_v2',
      language: 'en',
      header: { type: 'IMAGE', mediaUrl: 'https://cdn.example.test/a.png' },
    });
    expect(item).toMatchObject({
      providerMessageId: A,
      status: 'ENQUEUED',
      content: 'Hello from Emarath',
      source: 'DoubleTick',
    });
    expect(t.rows[0]).toMatchObject({ sentById: 'u1', dtMessageId: A });
    expect(t.attempts()).toBe(1);
    expect(t.audits.map((a) => a.action)).toEqual(['WHATSAPP_SENT']);
    expect(t.prisma.$queryRaw).toHaveBeenCalledTimes(1); // the lead lock around the claim
  });

  it('keeps the id DoubleTick reports, and asks about the message by it', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue({
      kind: 'accepted',
      status: 'SENT',
      messageId: 'dt-own-id',
    });
    await t.service.send(LEAD.id, send());
    expect(t.rows[0]).toMatchObject({
      status: 'SENT',
      dtMessageId: 'dt-own-id',
    });
  });

  it("refuses a number that is not the lead's own, before anything is written or sent", async () => {
    const t = setup();
    await expect(
      t.service.send(LEAD.id, send(A, { to: '971599999999' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.rows).toHaveLength(0);
    expect(t.doubleTick.sendTemplate).not.toHaveBeenCalled();
  });

  it("answers 404 for a lead outside the caller's scope", async () => {
    const t = setup();
    await expect(
      t.service.send('22222222-2222-4222-8222-222222222222', send()),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.doubleTick.sendTemplate).not.toHaveBeenCalled();
  });

  it('refuses an unknown template and one that needs values', async () => {
    const t = setup();
    await expect(
      t.service.send(LEAD.id, send(A, { templateName: 'nope' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      t.service.send(LEAD.id, send(A, { templateName: 'order_assist' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.doubleTick.sendTemplate).not.toHaveBeenCalled();
  });

  it("records DoubleTick's refusal as FAILED with its reason, counts nothing and answers with the row", async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue({
      kind: 'failed',
      reason: 'DoubleTick did not accept the message: Template not found',
    });
    const item = await t.service.send(LEAD.id, send());
    expect(item).toMatchObject({
      status: 'FAILED',
      failureReason:
        'DoubleTick did not accept the message: Template not found',
    });
    expect(t.attempts()).toBe(0);
    expect(t.audits).toHaveLength(0);
  });

  it('answers an unknown outcome with the PENDING row; the same id again asks DoubleTick instead of resending, and counts once', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    const first = await t.service.send(LEAD.id, send());
    expect(first.status).toBe(PENDING);
    expect(t.attempts()).toBe(0);

    const retried = await t.service.send(LEAD.id, send());
    const again = await t.service.send(LEAD.id, send());
    expect(retried.status).toBe('SENT');
    expect(again.status).toBe('SENT');
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledTimes(1);
    expect(t.attempts()).toBe(1);
    expect(t.audits).toHaveLength(1);
  });

  it('counts once when two retries settle the same unconfirmed message at the same time', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send());
    const [one, two] = await Promise.all([
      t.service.send(LEAD.id, send()),
      t.service.send(LEAD.id, send()),
    ]);
    expect([one.status, two.status]).toEqual(['SENT', 'SENT']);
    expect(t.doubleTick.getMessageStatus).toHaveBeenCalledTimes(2); // both raced past the check
    expect(t.attempts()).toBe(1);
    expect(t.audits).toHaveLength(1);
  });

  it('stays PENDING when the status check itself fails, without throwing', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send());
    t.doubleTick.getMessageStatus.mockRejectedValueOnce(
      new DoubleTickRefusedException('rate limited', 429),
    );
    await expect(t.service.send(LEAD.id, send())).resolves.toMatchObject({
      status: PENDING,
    });
    t.doubleTick.getMessageStatus.mockRejectedValueOnce(
      new GatewayTimeoutException('no answer'),
    );
    await expect(t.service.send(LEAD.id, send())).resolves.toMatchObject({
      status: PENDING,
    });
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('keeps a message DoubleTick has not heard of PENDING during the grace period, and fails it after (F3)', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send());
    t.doubleTick.getMessageStatus.mockResolvedValue(null);

    t.age(A, NOT_FOUND_GRACE_MS - 10_000);
    await expect(t.service.send(LEAD.id, send())).resolves.toMatchObject({
      status: PENDING,
    });

    t.age(A, NOT_FOUND_GRACE_MS + 1_000);
    await expect(t.service.send(LEAD.id, send())).resolves.toMatchObject({
      status: 'FAILED',
      failureReason:
        'DoubleTick has no record of this message, so it was not sent.',
    });
    expect(t.attempts()).toBe(0);
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('counts a message DoubleTick took and then failed to deliver once, then records it FAILED', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send());
    t.doubleTick.getMessageStatus.mockResolvedValue({
      ...SENT_TIMELINE,
      failedAt: '2026-11-19T10:00:05Z',
      failedReason: 'Message undeliverable',
    });
    await expect(t.service.send(LEAD.id, send())).resolves.toMatchObject({
      status: 'FAILED',
      failureReason: 'Message undeliverable',
    });
    expect(t.attempts()).toBe(1);
  });

  it('allows one unconfirmed message per lead: another id answers with it and sends nothing (F2)', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send(A));
    t.doubleTick.getMessageStatus.mockResolvedValue(null); // still in the grace period

    const other = await t.service.send(LEAD.id, send(B));
    expect(other).toMatchObject({ providerMessageId: A, status: PENDING });
    expect(t.rows).toHaveLength(1);
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledTimes(1);

    // It turns out DoubleTick had it: still nothing new is sent, and the agent sees it went out.
    t.doubleTick.getMessageStatus.mockResolvedValue(SENT_TIMELINE);
    await expect(t.service.send(LEAD.id, send(B))).resolves.toMatchObject({
      providerMessageId: A,
      status: 'SENT',
    });
    expect(t.doubleTick.sendTemplate).toHaveBeenCalledTimes(1);

    // Nothing unconfirmed any more: the next send goes out normally.
    t.doubleTick.sendTemplate.mockResolvedValue({
      ...ACCEPTED,
      messageId: C,
    });
    await expect(t.service.send(LEAD.id, send(C))).resolves.toMatchObject({
      providerMessageId: C,
      status: 'ENQUEUED',
    });
    expect(t.attempts()).toBe(2);
  });

  it('sends a new message once the unconfirmed one turns out FAILED', async () => {
    const t = setup();
    t.doubleTick.sendTemplate.mockResolvedValue(unknown);
    await t.service.send(LEAD.id, send(A));
    t.age(A, NOT_FOUND_GRACE_MS + 1_000);
    t.doubleTick.getMessageStatus.mockResolvedValue(null);
    t.doubleTick.sendTemplate.mockResolvedValue({ ...ACCEPTED, messageId: B });
    await expect(t.service.send(LEAD.id, send(B))).resolves.toMatchObject({
      providerMessageId: B,
      status: 'ENQUEUED',
    });
    expect(t.rows.map((r) => r.status)).toEqual(['FAILED', 'ENQUEUED']);
  });

  it('yields to a send that claimed the lead while this one was checking', async () => {
    const t = setup();
    // The first look finds nothing; under the lock, another request's claim is there.
    t.prisma.whatsappMessage.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'w-other',
        leadId: LEAD.id,
        providerMessageId: B,
        dtMessageId: null,
        createdAt: new Date(),
        status: PENDING,
        failureReason: null,
        sentById: 'u2',
        templateName: 'hello_v2',
        templateLanguage: 'en',
        content: null,
        sentBy: { name: 'Colleague' },
      });
    await expect(t.service.send(LEAD.id, send(A))).resolves.toMatchObject({
      providerMessageId: B,
      status: PENDING,
    });
    expect(t.rows).toHaveLength(0);
    expect(t.doubleTick.sendTemplate).not.toHaveBeenCalled();
  });

  it('refuses a message id that belongs to another lead', async () => {
    const t = setup();
    await t.service.send(LEAD.id, send(A));
    t.rows[0].leadId = '33333333-3333-4333-8333-333333333333';
    await expect(t.service.send(LEAD.id, send(A))).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('offers no templates while DoubleTick is off, so the composer keeps wa.me', async () => {
    const t = setup();
    t.doubleTick.enabled = false;
    await expect(t.service.templates()).resolves.toEqual({
      enabled: false,
      templates: [],
    });
    expect(t.doubleTick.listTemplates).not.toHaveBeenCalled();
  });
});

describe('template and status helpers', () => {
  it('marks templates with variables or without header media as not sendable', () => {
    expect(toTemplateItem(IMAGE_TEMPLATE).sendable).toBe(true);
    expect(toTemplateItem(VARIABLE_TEMPLATE).sendable).toBe(false);
    expect(
      toTemplateItem({
        ...IMAGE_TEMPLATE,
        components: [{ type: 'HEADER', format: 'VIDEO', variables: [] }],
      }).sendable,
    ).toBe(false);
  });

  it('reads the furthest step of the timeline; a known but unsent message is ENQUEUED', () => {
    const none: DoubleTickMessageStatus = {
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      failedReason: null,
    };
    expect(statusFromTimeline(none)).toBe('ENQUEUED');
    expect(statusFromTimeline({ ...none, sentAt: 'x' })).toBe('SENT');
    expect(statusFromTimeline({ ...none, sentAt: 'x', deliveredAt: 'y' })).toBe(
      'DELIVERED',
    );
    expect(
      statusFromTimeline({
        ...none,
        sentAt: 'x',
        deliveredAt: 'y',
        readAt: 'z',
      }),
    ).toBe('READ');
    expect(statusFromTimeline({ ...none, failedAt: 'z' })).toBe('FAILED');
  });
});

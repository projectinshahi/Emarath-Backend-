import {
  BadGatewayException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DOUBLETICK_BASE_URL,
  type DoubleTickConfig,
} from '../config/doubletick.config';

/** How long one call may wait on DoubleTick, its answer included, before it is abandoned. */
export const DOUBLETICK_TIMEOUT_MS = 15_000;

export const DOUBLETICK_DISABLED_MESSAGE =
  'WhatsApp sending through DoubleTick is not set up on this server.';

/** The most of DoubleTick's own text that reaches a log line or an error message. */
const MAX_ECHO = 300;

/** One connected channel, as List Channel Details returns it. */
export interface DoubleTickChannel {
  channelId: string;
  wabaNumber: string | null;
  displayName: string | null;
  status: string;
}

export interface DoubleTickTemplateComponent {
  type: string;
  format?: string;
  text?: string;
  variables?: { name?: string; mediaUrl?: string }[];
}

/** One template, as Get Templates (`/v2/templates`) returns it. */
export interface DoubleTickTemplate {
  id: number;
  name: string;
  language: string;
  category: string;
  status: string;
  wabaPhoneNumber: string;
  components: DoubleTickTemplateComponent[];
}

export interface DoubleTickTemplateSend {
  to: string;
  /** Our UUID v4: DoubleTick's `messageId`, so the send can be looked up after a timeout. */
  messageId: string;
  templateName: string;
  language: string;
  header?: { type: string; mediaUrl: string };
}

/**
 * What became of one template send, as DoubleTick's answer shows it.
 * - `accepted`: its entry says ENQUEUED (the reference) or SENT (the guide). `messageId` is the id
 *   DoubleTick reported, when it reported one.
 * - `failed`: DoubleTick refused it, either as the entry's FAILED or as a 4xx: nothing was sent.
 * - `unknown`: no answer, a 5xx, or an answer that cannot be read — it may or may not have gone out.
 */
export type DoubleTickSendOutcome =
  | { kind: 'accepted'; status: 'ENQUEUED' | 'SENT'; messageId: string | null }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown'; why: string };

/** Get Message Status: the delivery timeline, each step null until it happens. */
export interface DoubleTickMessageStatus {
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  failedReason: string | null;
}

/** DoubleTick answered, and said no (a non-2xx status). `message` is safe to show the caller. */
export class DoubleTickRefusedException extends BadGatewayException {
  constructor(
    message: string,
    readonly providerStatus: number,
  ) {
    super(message);
  }
}

/** DoubleTick could not be asked, or did not answer in time. */
export class DoubleTickNoAnswerException extends GatewayTimeoutException {}

const isTimeout = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'TimeoutError';

/** A failed connection, by code or error name, never by message: fetch can repeat a header. */
function failureCode(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === 'string') return code;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'unknown error';
}

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Phone-like digit runs (7+ digits) cut to their last four, so a log line names no customer. */
export const maskDigits = (text: string): string =>
  text.replace(/\+?\d{7,}/g, (run) => `…${run.slice(-4)}`);

/** One line, capped: text from DoubleTick made safe to echo. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_ECHO ? `${flat.slice(0, MAX_ECHO)}…` : flat;
}

/**
 * Reads Send Template's 2xx answer. DoubleTick's two pages disagree on its shape — the reference
 * describes one entry per message (ENQUEUED with a messageId, or FAILED with an errorMessage) and
 * leaves the 201 body undefined; the guide prints a single `{status: "SENT", recipient, messageId}`
 * — so a list, a `{messages: [...]}` envelope and a bare object are all read. Exactly one entry is
 * expected, since one message is sent. Anything else is `unknown`, never a guess at success.
 * `clean` makes DoubleTick's reason safe to show (the key redacted, one line, capped).
 */
export function readSendAnswer(
  text: string,
  clean: (reason: string) => string = oneLine,
): DoubleTickSendOutcome {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: 'unknown', why: 'the answer is not JSON' };
  }
  const entries = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.messages)
      ? body.messages
      : isRecord(body)
        ? [body]
        : [];
  const entry: unknown = entries.length === 1 ? entries[0] : undefined;
  if (!isRecord(entry)) {
    return {
      kind: 'unknown',
      why: `expected one message entry, found ${entries.length}`,
    };
  }
  const status = textOrNull(entry.status)?.toUpperCase() ?? '';
  if (status === 'ENQUEUED' || status === 'SENT') {
    return { kind: 'accepted', status, messageId: textOrNull(entry.messageId) };
  }
  if (status === 'FAILED') {
    const reason =
      textOrNull(entry.errorMessage) ??
      textOrNull(entry.message) ??
      textOrNull(entry.error);
    return {
      kind: 'failed',
      reason: reason
        ? `DoubleTick did not accept the message: ${clean(reason)}`
        : 'DoubleTick did not accept the message.',
    };
  }
  return {
    kind: 'unknown',
    why: `its status is ${status ? `"${status}"` : 'missing'}`,
  };
}

/**
 * The DoubleTick public API (docs.doubletick.io): `Authorization: <public key>` on every call,
 * errors as `{statusCode, message, error}`. Backend-only: the key never reaches a log line, an
 * error or a response, and a redirect is refused rather than followed, so the key cannot be
 * carried to another host. Phone-like digits in DoubleTick's error text are masked in logs.
 *
 * The reads (channel, templates, message status) fail as the caller's HTTP errors: 503 while
 * DoubleTick is off; 504 (`DoubleTickNoAnswerException`) when it does not answer in time or cannot
 * be reached; 502 (`DoubleTickRefusedException`) for a non-2xx answer; 502 for an unreadable one.
 * A send never throws for DoubleTick's answer: it reports a `DoubleTickSendOutcome`. Nothing is
 * retried here: whether a send is safe to repeat is the caller's decision.
 */
@Injectable()
export class DoubleTickClient {
  private readonly logger = new Logger(DoubleTickClient.name);
  private readonly config: DoubleTickConfig;

  constructor(config: ConfigService) {
    this.config = config.getOrThrow<DoubleTickConfig>('doubletick');
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** The confirmed sending number (digits, no "+"), or null while DoubleTick is off. */
  get wabaNumber(): string | null {
    return this.config.enabled ? this.config.wabaNumber : null;
  }

  /** List Channel Details, filtered to the configured number. Null when it is not connected. */
  async getChannel(): Promise<DoubleTickChannel | null> {
    const waba = this.requireWaba();
    const answer = await this.readJson(
      'channel profile',
      `/organization/channel/profile?wabaNumber=${waba}`,
    );
    const channels = isRecord(answer) ? answer.channels : undefined;
    if (!Array.isArray(channels)) {
      throw this.unreadable('channel profile', 'it has no channels list');
    }
    const match = channels
      .filter(isRecord)
      .map((c) => ({
        channelId: textOrNull(c.channelId) ?? '',
        wabaNumber: textOrNull(c.wabaNumber),
        displayName: textOrNull(c.displayName),
        status: textOrNull(c.status) ?? '',
      }))
      .find((c) => c.wabaNumber?.replace(/^\+/, '') === waba);
    return match ?? null;
  }

  /** Get Templates: the APPROVED templates of the configured number (DoubleTick's default). */
  async listTemplates(): Promise<DoubleTickTemplate[]> {
    const waba = this.requireWaba();
    const answer = await this.readJson(
      'templates',
      `/v2/templates?wabaPhoneNumbers=${waba}`,
    );
    if (!Array.isArray(answer)) {
      throw this.unreadable('templates', 'it is not a list');
    }
    return answer.filter(
      (t): t is DoubleTickTemplate =>
        isRecord(t) &&
        typeof t.name === 'string' &&
        typeof t.language === 'string' &&
        Array.isArray(t.components),
    );
  }

  /**
   * Send Whatsapp Template Message: one message, from the configured number (with its "+", as the
   * reference's example writes it). Reports what DoubleTick said, never throwing for its answer:
   * a 4xx is `failed` (refused, nothing sent); no answer, a 5xx or an unreadable 2xx is `unknown`.
   */
  async sendTemplate(
    send: DoubleTickTemplateSend,
  ): Promise<DoubleTickSendOutcome> {
    const waba = this.requireWaba();
    const started = Date.now();
    let text: string;
    try {
      text = await this.request('send template', '/whatsapp/message/template', {
        messages: [
          {
            from: `+${waba}`,
            to: send.to,
            messageId: send.messageId,
            content: {
              templateName: send.templateName,
              language: send.language,
              templateData: {
                ...(send.header ? { header: send.header } : {}),
                body: { placeholders: [] },
              },
            },
          },
        ],
      });
    } catch (error) {
      if (error instanceof DoubleTickNoAnswerException) {
        return { kind: 'unknown', why: 'DoubleTick did not answer' };
      }
      if (error instanceof DoubleTickRefusedException) {
        return error.providerStatus >= 500 || error.providerStatus === 408
          ? { kind: 'unknown', why: `HTTP ${error.providerStatus}` }
          : { kind: 'failed', reason: error.message };
      }
      throw error;
    }

    const outcome = readSendAnswer(text, (reason) => this.redact(reason));
    const after = `${Date.now() - started} ms`;
    if (outcome.kind === 'accepted') {
      const id =
        outcome.messageId === null
          ? 'no id returned'
          : outcome.messageId === send.messageId
            ? 'our id echoed'
            : "DoubleTick's own id";
      this.logger.log(
        `DoubleTick send template: ${outcome.status} (${id}) after ${after}`,
      );
    } else if (outcome.kind === 'failed') {
      this.logger.warn(
        `DoubleTick send template: FAILED after ${after}: ${maskDigits(outcome.reason)}`,
      );
    } else {
      this.logger.warn(
        `DoubleTick send template: outcome unknown after ${after}: ${outcome.why}`,
      );
    }
    return outcome;
  }

  /** Get Message Status. Null when DoubleTick holds no message with this id (404). */
  async getMessageStatus(
    messageId: string,
  ): Promise<DoubleTickMessageStatus | null> {
    let answer: unknown;
    try {
      answer = await this.readJson(
        'message status',
        `/whatsapp/message/status?messageId=${encodeURIComponent(messageId)}`,
      );
    } catch (error) {
      if (
        error instanceof DoubleTickRefusedException &&
        error.providerStatus === 404
      ) {
        return null;
      }
      throw error;
    }
    if (!isRecord(answer)) {
      throw this.unreadable('message status', 'it is not an object');
    }
    return {
      sentAt: textOrNull(answer.sentAt),
      deliveredAt: textOrNull(answer.deliveredAt),
      readAt: textOrNull(answer.readAt),
      failedAt: textOrNull(answer.failedAt),
      failedReason: textOrNull(answer.failedReason),
    };
  }

  private requireWaba(): string {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException(DOUBLETICK_DISABLED_MESSAGE);
    }
    return this.config.wabaNumber;
  }

  private async readJson(operation: string, path: string): Promise<unknown> {
    const text = await this.request(operation, path);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw this.unreadable(operation, 'it is not JSON');
    }
  }

  /** One call; the 2xx answer's text, or a typed failure. GET without a body, POST with one. */
  private async request(
    operation: string,
    path: string,
    body?: unknown,
  ): Promise<string> {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException(DOUBLETICK_DISABLED_MESSAGE);
    }
    const started = Date.now();
    const elapsed = () => `${Date.now() - started} ms`;
    let status: number;
    let text: string;
    try {
      const response = await fetch(`${DOUBLETICK_BASE_URL}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'manual',
        headers: {
          Authorization: this.config.apiKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(DOUBLETICK_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (isTimeout(error)) {
        this.logger.warn(`DoubleTick ${operation}: no answer in time`);
        throw new DoubleTickNoAnswerException(
          `DoubleTick did not answer within ${DOUBLETICK_TIMEOUT_MS / 1000} seconds.`,
        );
      }
      this.logger.warn(
        `DoubleTick ${operation}: could not connect (${failureCode(error)}) after ${elapsed()}`,
      );
      throw new DoubleTickNoAnswerException('DoubleTick could not be reached.');
    }

    if (status < 200 || status > 299) {
      const reason = this.reasonOf(text);
      this.logger.warn(
        `DoubleTick ${operation}: HTTP ${status} after ${elapsed()}${reason ? `: ${maskDigits(reason)}` : ''}`,
      );
      const message =
        status === 401
          ? 'DoubleTick refused the API key.'
          : status === 403
            ? 'The DoubleTick API key lacks permission for this action.'
            : status === 429
              ? 'DoubleTick is rate-limiting requests. Try again in a moment.'
              : `DoubleTick refused the request${reason ? `: ${reason}` : '.'}`;
      throw new DoubleTickRefusedException(message, status);
    }
    return text;
  }

  /** DoubleTick's `message` from an error body, made safe to show (key redacted, one line). */
  private reasonOf(text: string): string {
    let reason = text;
    try {
      const parsed = JSON.parse(text) as { message?: unknown };
      if (typeof parsed.message === 'string') reason = parsed.message;
      else if (Array.isArray(parsed.message)) {
        reason = parsed.message.join('; ');
      }
    } catch {
      // not JSON: echo the (redacted, capped) text itself
    }
    return this.redact(reason);
  }

  /** The key removed, then one line, capped. */
  private redact(text: string): string {
    const safe = this.config.enabled
      ? text.split(this.config.apiKey).join('[redacted]')
      : text;
    return oneLine(safe);
  }

  private unreadable(operation: string, why: string): BadGatewayException {
    this.logger.warn(`DoubleTick ${operation}: unreadable answer, ${why}`);
    return new BadGatewayException(
      'DoubleTick sent an answer that could not be read.',
    );
  }
}

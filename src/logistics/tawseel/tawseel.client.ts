import {
  BadGatewayException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TawseelConfig } from '../../config/tawseel.config';

/** How long one call may wait on Tawseel, its answer included, before it is abandoned. */
export const TAWSEEL_TIMEOUT_MS = 15_000;

/** Shown when a Tawseel action is asked for while Tawseel is not configured. */
export const TAWSEEL_DISABLED_MESSAGE =
  'Tawseel is not set up on this server, so this action is unavailable.';

/** The most of Tawseel's own text that reaches a log line or an error message. */
const MAX_ECHO = 300;

/**
 * A request body, in one of the two formats the API document's examples send: most operations as
 * multipart form-data, and the pickup request, pickup location and single order as raw JSON. An
 * operation that takes no body, such as Get Pickup Locations, sends none.
 */
export type TawseelBody =
  { form: Record<string, string> } | { json: Record<string, unknown> };

/** One pickup location on the Tawseel account, as Get Pickup Locations lists it. */
export interface TawseelPickupLocation {
  /** Tawseel's id for the location: the `pickup_id` its orders and pickup requests name. */
  pickupId: string;
  locationName: string | null;
  contactPerson: string | null;
  contactNo: string | null;
  address: string | null;
  pickupCity: string | null;
  /** The paper size the location prints AWB labels on (A4, A5 and A6 appear in the document). */
  awbSize: string | null;
}

export interface TawseelPickupLocationListResponse {
  rows: TawseelPickupLocation[];
  total: number;
}

/**
 * The options of one call: always POST, the credentials in the `api` and `pwd` headers and never in
 * the URL, and the body in its operation's documented format. A form body takes its multipart
 * boundary from fetch, so no Content-Type is set for it here. A redirect is returned, not followed:
 * fetch would carry these two headers to wherever it points, since it strips only `Authorization`.
 */
export function tawseelRequestInit(
  credentials: { apiKey: string; password: string },
  body?: TawseelBody,
): RequestInit {
  const headers: Record<string, string> = {
    api: credentials.apiKey,
    pwd: credentials.password,
  };
  const init: RequestInit = { method: 'POST', redirect: 'manual', headers };
  if (body === undefined) return init;
  if ('form' in body) {
    const form = new FormData();
    for (const [key, value] of Object.entries(body.form)) {
      form.append(key, value);
    }
    return { ...init, body: form };
  }
  return {
    ...init,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body.json),
  };
}

/** A value Tawseel sends as text (its ids arrive as strings or as numbers), or null. */
function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** One entry of Get Pickup Locations' `results`, or null when it names no pickup id. */
function toPickupLocation(entry: unknown): TawseelPickupLocation | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return null;
  }
  const row = entry as Record<string, unknown>;
  const pickupId = textOf(row.pickup_id);
  if (!pickupId?.trim()) return null;
  return {
    pickupId,
    locationName: textOf(row.location_name),
    contactPerson: textOf(row.contact_person),
    contactNo: textOf(row.contact_no),
    address: textOf(row.address_1),
    pickupCity: textOf(row.pickup_city),
    awbSize: textOf(row.awb_size),
  };
}

const isTimeout = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'TimeoutError';

/**
 * Why a connection failed, by code (ENOTFOUND, ECONNREFUSED…) or error name, and never by message:
 * fetch's refusal of a header value repeats that value, which here is a credential.
 */
function failureCode(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === 'string') return code;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'unknown error';
}

/**
 * The Tawseel courier API (its "Integration REST APIs" document): one POST per operation to
 * `<TAWSEEL_BASE_URL>/index.php/tawseel_api/<operation>`, authenticated by the `api` and `pwd`
 * headers. Phase 1 calls Get Pickup Locations only.
 *
 * Tawseel answers a refusal with HTTP 200 and `"response": false`, so success is `response: true`
 * and nothing else. Every failure becomes the caller's HTTP error: 503 while Tawseel is not set up;
 * 504 when it gives no answer within TAWSEEL_TIMEOUT_MS; 502 when it cannot be reached, answers with
 * a non-2xx status or with a body that is not the documented JSON, or refuses, the refusal carrying
 * Tawseel's own message. Nothing is retried here: whether a call is safe to repeat is the caller's
 * decision, and a booking is not.
 *
 * The credentials never reach a log line, an error or a response. Any text from Tawseel has them
 * redacted before it is logged or returned, and a failed connection is logged by its code alone.
 */
@Injectable()
export class TawseelClient {
  private readonly logger = new Logger(TawseelClient.name);
  private readonly config: TawseelConfig;

  constructor(config: ConfigService) {
    this.config = config.getOrThrow<TawseelConfig>('tawseel');
  }

  /** Get Pickup Locations: the account's pickup locations. Read-only, and it takes no body. */
  getPickupLocations(): Promise<TawseelPickupLocation[]> {
    const operation = 'get_PickupLists';
    return this.post(operation, ({ results }) => {
      if (!Array.isArray(results)) {
        throw this.unreadable(operation, 'it has no results list');
      }
      return results.map((entry: unknown, index) => {
        const location = toPickupLocation(entry);
        if (!location) {
          throw this.unreadable(
            operation,
            `results[${index}] has no pickup_id`,
          );
        }
        return location;
      });
    });
  }

  /**
   * One call. Once Tawseel says `response: true`, `read` turns its answer into the operation's
   * result, or refuses it as unreadable; only then is the call logged as a success.
   */
  private async post<T>(
    operation: string,
    read: (answer: Record<string, unknown>) => T,
    body?: TawseelBody,
  ): Promise<T> {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException(TAWSEEL_DISABLED_MESSAGE);
    }
    const { baseUrl, apiKey, password } = this.config;
    const started = Date.now();
    const elapsed = () => `${Date.now() - started} ms`;

    let status: number;
    let text: string;
    try {
      const response = await fetch(
        `${baseUrl}/index.php/tawseel_api/${operation}`,
        {
          ...tawseelRequestInit({ apiKey, password }, body),
          signal: AbortSignal.timeout(TAWSEEL_TIMEOUT_MS),
        },
      );
      status = response.status;
      text = await response.text();
    } catch (error) {
      const seconds = TAWSEEL_TIMEOUT_MS / 1000;
      if (isTimeout(error)) {
        this.logger.warn(`Tawseel ${operation}: no answer within ${seconds} s`);
        throw new GatewayTimeoutException(
          `Tawseel did not answer within ${seconds} seconds. Try again.`,
        );
      }
      this.logger.warn(
        `Tawseel ${operation}: could not connect (${failureCode(error)}) after ${elapsed()}`,
      );
      throw new BadGatewayException('Tawseel could not be reached. Try again.');
    }

    if (status < 200 || status > 299) {
      this.logger.warn(
        `Tawseel ${operation}: HTTP ${status} after ${elapsed()}: ${this.echo(text)}`,
      );
      throw new BadGatewayException(`Tawseel answered with HTTP ${status}.`);
    }

    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      throw this.unreadable(operation, `it is not JSON: ${this.echo(text)}`);
    }
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
      throw this.unreadable(operation, 'it is not a JSON object');
    }
    const answer = reply as Record<string, unknown>;

    if (answer.response === false) {
      const message =
        typeof answer.message === 'string' ? this.echo(answer.message) : '';
      this.logger.warn(
        `Tawseel ${operation}: refused after ${elapsed()}${message ? `: ${message}` : ''}`,
      );
      throw new BadGatewayException(
        message
          ? `Tawseel refused the request: ${message}`
          : 'Tawseel refused the request.',
      );
    }
    if (answer.response !== true) {
      throw this.unreadable(operation, 'its "response" is not true or false');
    }
    const result = read(answer);
    this.logger.log(`Tawseel ${operation}: ok after ${elapsed()}`);
    return result;
  }

  /** A 502 for an answer that is not the documented JSON. What was wrong is logged, not returned. */
  private unreadable(operation: string, why: string): BadGatewayException {
    this.logger.warn(`Tawseel ${operation}: unreadable answer, ${why}`);
    return new BadGatewayException(
      'Tawseel sent an answer that could not be read.',
    );
  }

  /**
   * Text from Tawseel, made safe to log or return: the credentials redacted (as sent and as
   * URL-encoded) before anything is cut, so no part of one survives, then one line, capped.
   */
  private echo(text: string): string {
    let safe = text;
    if (this.config.enabled) {
      for (const secret of [this.config.apiKey, this.config.password]) {
        for (const form of new Set([secret, encodeURIComponent(secret)])) {
          safe = safe.split(form).join('[redacted]');
        }
      }
    }
    safe = safe.replace(/\s+/g, ' ').trim();
    return safe.length > MAX_ECHO ? `${safe.slice(0, MAX_ECHO)}…` : safe;
  }
}

import { registerAs } from '@nestjs/config';

/**
 * Tawseel courier API configuration (Tawseel integration, Phase 1). Its own `tawseel` namespace,
 * read via `ConfigService.getOrThrow<TawseelConfig>('tawseel')`, so application code never reads
 * `process.env` directly (CLAUDE §5).
 *
 * Tawseel is optional. Without `TAWSEEL_BASE_URL` the server starts with it off and every Tawseel
 * route answers 503. With it, `TAWSEEL_API_KEY` and `TAWSEEL_PASSWORD` are required and the app
 * refuses to boot without them, as Resend does. The base URL is the https origin of Tawseel's API
 * (staging or production, from its API document) and nothing after it, because each call appends
 * `/index.php/tawseel_api/<operation>`; plain http is refused because the credentials travel in
 * request headers.
 *
 * The key and password are sent as set, less any spaces at either end, which a header value
 * cannot carry. In a `.env` file wrap each in single quotes: dotenv ends an unquoted value at its
 * first `#`. No error here ever repeats a value.
 */
export type TawseelConfig =
  | { enabled: false }
  | { enabled: true; baseUrl: string; apiKey: string; password: string };

/** What a request header value can carry: printable ASCII, so no line break or curly quote. */
const HEADER_SAFE = /^[\x20-\x7E]+$/;

function tawseelOrigin(raw: string): string {
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    url = null;
  }
  const problem = !url
    ? 'is not a valid URL'
    : url.protocol !== 'https:'
      ? 'must use https'
      : url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        ? 'must be an origin only, with no path, query or credentials'
        : null;
  if (problem || !url) {
    throw new Error(
      `TAWSEEL_BASE_URL ${problem}. Set it to the https origin of Tawseel's API, the staging or production address in its API document.`,
    );
  }
  return url.origin;
}

function credential(name: 'TAWSEEL_API_KEY' | 'TAWSEEL_PASSWORD'): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be set when TAWSEEL_BASE_URL is set.`);
  }
  if (!HEADER_SAFE.test(value)) {
    throw new Error(
      `${name} must be printable ASCII on one line, since it is sent as a request header: check it for a line break or a curly quote.`,
    );
  }
  return value;
}

export default registerAs('tawseel', (): TawseelConfig => {
  const baseUrl = process.env.TAWSEEL_BASE_URL?.trim();
  if (!baseUrl) return { enabled: false };
  return {
    enabled: true,
    baseUrl: tawseelOrigin(baseUrl),
    apiKey: credential('TAWSEEL_API_KEY'),
    password: credential('TAWSEEL_PASSWORD'),
  };
});

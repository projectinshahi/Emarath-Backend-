import { registerAs } from '@nestjs/config';
import { resolveEnvironment } from './configuration';

/**
 * File storage configuration (FND-05.2, ADR-0106). Its own `storage` namespace, consumed via
 * `ConfigService.get<StorageConfig>('storage')` so application code never reads
 * `process.env` directly (CLAUDE §5).
 *
 * The provider follows the environment and needs no variable: development (and the test suite)
 * keeps the local-filesystem adapter, so uploads work with no account or credentials; staging
 * and production have no file storage (`disabled`), so the server starts without one and every
 * file action answers 503. Local storage is never used outside development: nothing serves its
 * links, and a hosted disk such as Render's is wiped on every deploy and restart.
 */
export type StorageProvider = 'local' | 'disabled';

export interface StorageConfig {
  provider: StorageProvider;
  /** Lifetime of a signed download URL, in seconds. */
  signedUrlTtlSec: number;
  /** Maximum accepted upload size, in bytes. */
  maxBytes: number;
  /** Allowed file extensions (lower-case, no dot). */
  allowedExtensions: string[];
  /** Local adapter: directory the dev files live under (git-ignored). */
  localDir: string;
  /** Local adapter: origin the signed dev URL points at. */
  localBaseUrl: string;
  /** Local adapter: HMAC secret for signing dev download URLs. */
  localSigningSecret: string;
}

/** Allowed types the Documents filter exposes (video: XLSX/PNG/JPG/PDF/DOCX/TXT/CSV/SVG). */
const DEFAULT_ALLOWED_EXTENSIONS = [
  'xlsx',
  'png',
  'jpg',
  'jpeg',
  'pdf',
  'docx',
  'txt',
  'csv',
  'svg',
];

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
/** Signs development links only: the local adapter never runs outside development. */
export const DEV_INSECURE_SIGNING_SECRET =
  'dev-insecure-storage-signing-secret';

/**
 * `STORAGE_MAX_BYTES` when set: a positive whole number of bytes, or the app refuses to boot.
 * `parseInt` would read an empty value as NaN, breaking the upload limit, and "25MB" as 25.
 */
function resolveMaxBytes(): number {
  const raw = process.env.STORAGE_MAX_BYTES;
  if (raw === undefined) return DEFAULT_MAX_BYTES;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(
      `Invalid STORAGE_MAX_BYTES "${raw}". Expected a positive whole number of bytes, such as ${DEFAULT_MAX_BYTES}.`,
    );
  }
  return Number(raw);
}

export default registerAs('storage', (): StorageConfig => {
  const allowedExtensions = (
    process.env.STORAGE_ALLOWED_EXTENSIONS?.split(',') ??
    DEFAULT_ALLOWED_EXTENSIONS
  )
    .map((ext) => ext.trim().toLowerCase().replace(/^\./, ''))
    .filter((ext) => ext.length > 0);

  return {
    provider: resolveEnvironment() === 'development' ? 'local' : 'disabled',
    signedUrlTtlSec: Number.parseInt(
      process.env.STORAGE_SIGNED_URL_TTL_SEC ?? '300',
      10,
    ),
    maxBytes: resolveMaxBytes(),
    allowedExtensions,
    localDir: process.env.STORAGE_LOCAL_DIR ?? '.storage',
    localBaseUrl:
      process.env.STORAGE_LOCAL_BASE_URL ?? 'http://localhost:5001/api',
    localSigningSecret: DEV_INSECURE_SIGNING_SECRET,
  };
});

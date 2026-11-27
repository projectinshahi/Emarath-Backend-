import {
  CanActivate,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { StorageService } from './storage.service';

export const STORAGE_DISABLED_MESSAGE =
  'File storage is not set up on this server, so files cannot be uploaded or downloaded.';

const unavailable = () =>
  Promise.reject(new ServiceUnavailableException(STORAGE_DISABLED_MESSAGE));

/**
 * Staging/production storage while the deployment has none (ADR-0106): nothing is stored, signed
 * or removed, and every call refuses with 503 rather than pretending — as `DisabledMailerService`
 * does for email.
 */
@Injectable()
export class DisabledStorageService extends StorageService {
  readonly enabled = false;

  put(): Promise<never> {
    return unavailable();
  }

  getSignedDownloadUrl(): Promise<never> {
    return unavailable();
  }

  delete(): Promise<never> {
    return unavailable();
  }
}

/**
 * Refuses a file route with 503 before it runs while storage is off, so a route that writes rows
 * and then signs a link (a Documents edit) never saves and then reports a failure. Runs after the
 * global authentication and role guards, so 401 and 403 keep their meaning.
 */
@Injectable()
export class StorageEnabledGuard implements CanActivate {
  constructor(private readonly storage: StorageService) {}

  canActivate(): boolean {
    if (!this.storage.enabled) {
      throw new ServiceUnavailableException(STORAGE_DISABLED_MESSAGE);
    }
    return true;
  }
}

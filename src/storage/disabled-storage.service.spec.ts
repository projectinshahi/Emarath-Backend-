import { ServiceUnavailableException } from '@nestjs/common';
import type { StorageService } from './storage.service';
import {
  DisabledStorageService,
  STORAGE_DISABLED_MESSAGE,
  StorageEnabledGuard,
} from './disabled-storage.service';

/* Without file storage (ADR-0106) nothing is stored or signed, and nothing claims it was. */
describe('DisabledStorageService', () => {
  // Called as every consumer calls it: through the StorageService port.
  const storage: StorageService = new DisabledStorageService();

  it('reports itself off', () => {
    expect(storage.enabled).toBe(false);
  });

  it.each([
    [
      'put',
      () =>
        storage.put({
          body: Buffer.from('x'),
          originalFileName: 'a.pdf',
          contentType: 'application/pdf',
        }),
    ],
    ['getSignedDownloadUrl', () => storage.getSignedDownloadUrl('k')],
    ['delete', () => storage.delete('k')],
  ])('refuses %s with a 503', async (_name, call) => {
    const refusal = call();
    await expect(refusal).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(refusal).rejects.toThrow(STORAGE_DISABLED_MESSAGE);
  });
});

describe('StorageEnabledGuard', () => {
  const guardFor = (enabled: boolean) =>
    new StorageEnabledGuard({ enabled } as StorageService);

  it('lets a file route run while storage is on', () => {
    expect(guardFor(true).canActivate()).toBe(true);
  });

  it('refuses it with a 503 while storage is off', () => {
    expect(() => guardFor(false).canActivate()).toThrow(
      new ServiceUnavailableException(STORAGE_DISABLED_MESSAGE),
    );
  });
});

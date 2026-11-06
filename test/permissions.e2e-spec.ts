import { INestApplication, Logger } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '../src/generated/prisma/client';
import { grantToRow } from '../src/permissions/effective-permissions';
import { createE2EApp, stubLiveAccounts } from './e2e-app';

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const NOT_A_UUID = '/api/leads/not-a-uuid';

/**
 * The permission check wired into the running app (B2A / ADR-0102). `GET /api/leads/:id` needs
 * leads.view; with a malformed id, a request the guards admit reaches the id pipe (400), and one
 * they refuse stops at 403. No database is involved: the account lookup is stubbed with the grants
 * under test (see e2e-app.ts).
 */
describe('Permission check (e2e)', () => {
  /** An agent whose named role is sound but whose stored grants hold no leads.view. */
  const withoutLeadsView = (account: ReturnType<typeof stubLiveAccounts>) =>
    account.mockResolvedValue([
      {
        baseRole: UserRole.SALES_AGENT,
        roleDeletedAt: null,
        permissions: [
          grantToRow({ module: 'dashboard', actions: ['view'], scope: 'OWN' }),
        ],
      },
    ] as never);

  describe('enforcing', () => {
    let app: INestApplication<App>;
    let account: ReturnType<typeof stubLiveAccounts>;
    let cookie: string;

    beforeAll(async () => {
      ({ app, account } = await createE2EApp(UserRole.SALES_AGENT, 'enforce'));
      const token = await app.get(JwtService).signAsync({
        sub: E2E_USER_ID,
        role: UserRole.SALES_AGENT,
        team: 'Sales',
      });
      cookie = `access_token=${token}`;
    });
    afterAll(() => app.close());

    it('admits an account holding the permission (its role default, no link)', async () => {
      const response = await request(app.getHttpServer())
        .get(NOT_A_UUID)
        .set('Cookie', cookie);
      expect(response.status).toBe(400);
    });

    it('refuses an account whose stored grants lack it, from the next request', async () => {
      withoutLeadsView(account);
      const response = await request(app.getHttpServer())
        .get(NOT_A_UUID)
        .set('Cookie', cookie);
      expect(response.status).toBe(403);
    });

    it('keeps public routes open', async () => {
      const response = await request(app.getHttpServer()).get('/api/health');
      expect(response.status).toBe(200);
    });
  });

  describe('observing (as shipped)', () => {
    let app: INestApplication<App>;
    let account: ReturnType<typeof stubLiveAccounts>;
    let cookie: string;
    let warn: jest.SpyInstance;

    beforeAll(async () => {
      ({ app, account } = await createE2EApp(UserRole.SALES_AGENT));
      const token = await app.get(JwtService).signAsync({
        sub: E2E_USER_ID,
        role: UserRole.SALES_AGENT,
        team: 'Sales',
      });
      cookie = `access_token=${token}`;
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterAll(async () => {
      warn.mockRestore();
      await app.close();
    });

    it('lets the same request through and logs that it would refuse it', async () => {
      withoutLeadsView(account);
      const response = await request(app.getHttpServer())
        .get(NOT_A_UUID)
        .set('Cookie', cookie);
      expect(response.status).toBe(400);
      expect(
        (warn.mock.calls as unknown[][]).some((call) =>
          String(call[0]).startsWith(
            'Would refuse LeadsController.detail for SALES_AGENT',
          ),
        ),
      ).toBe(true);
    });

    it('refuses MIS on a sales route through the role rules', async () => {
      const token = await app
        .get(JwtService)
        .signAsync({ sub: E2E_USER_ID, role: UserRole.MIS, team: null });
      account.mockResolvedValue([
        { baseRole: null, roleDeletedAt: null, permissions: [] },
      ] as never);
      const response = await request(app.getHttpServer())
        .get(NOT_A_UUID)
        .set('Cookie', `access_token=${token}`);
      expect(response.status).toBe(403);
    });
  });
});

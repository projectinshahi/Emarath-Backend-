import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { UserRole } from '../src/generated/prisma/client';
import { createE2EApp } from './e2e-app';

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const RECORD = '33333333-3333-4333-8333-333333333333';

/**
 * Deleting a lead (single or bulk) or a follow-up is the administrator's alone (client "CRM Users
 * and Permissions" §4, ADR-0100). Proven over HTTP, where a hand-sent request lands whatever the UI
 * hides: every other role is refused by the guard with a well-formed request, and the administrator
 * passes the guard — a malformed one then reaches validation (400), which runs only after the guard.
 * No database is involved (see e2e-app.ts).
 */
describe('Record deletion is Admin only (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    ({ app } = await createE2EApp());
  });

  afterAll(async () => {
    await app.close();
  });

  const cookieFor = async (role: UserRole): Promise<string> => {
    const token = await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' });
    return `access_token=${token}`;
  };

  const DELETES = [
    ['delete', `/api/leads/${RECORD}`, {}],
    ['post', '/api/leads/bulk/delete', { ids: [RECORD] }],
    ['delete', `/api/activities/${RECORD}`, {}],
  ] as const;

  const NOT_ADMIN = Object.values(UserRole).filter(
    (role) => role !== UserRole.SUPERADMIN,
  );

  describe.each(NOT_ADMIN)('%s', (role) => {
    it.each(DELETES)('is refused %s %s → 403', async (verb, path, body) => {
      const response = await request(app.getHttpServer())
        [verb](path)
        .set('Cookie', await cookieFor(role))
        .send(body);
      expect(response.status).toBe(403);
    });
  });

  it.each([
    ['delete', '/api/leads/not-a-uuid', {}],
    ['post', '/api/leads/bulk/delete', { ids: ['not-a-uuid'] }],
    ['delete', '/api/activities/not-a-uuid', {}],
  ] as const)(
    'lets SUPERADMIN through the guard: %s %s reaches validation → 400',
    async (verb, path, body) => {
      const response = await request(app.getHttpServer())
        [verb](path)
        .set('Cookie', await cookieFor(UserRole.SUPERADMIN))
        .send(body);
      expect(response.status).toBe(400);
    },
  );

  it('refuses an unauthenticated delete before any role check → 401', async () => {
    await request(app.getHttpServer())
      .delete(`/api/leads/${RECORD}`)
      .expect(401);
  });
});

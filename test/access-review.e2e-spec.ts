import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { UserRole } from '../src/generated/prisma/client';
import { createE2EApp } from './e2e-app';

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const ROUTES = ['/api/access-review', '/api/access-review/export'];

/**
 * Contract test for the access review: who may reach it and what the pipes refuse. As in the
 * restrictions e2e, the database does not run under the Jest VM: a malformed filter tells the
 * guard's 403 from the pipe's 400, so no read ever runs here. The reads, the file and its audit
 * event are covered by the service unit tests and the disposable-database check.
 */
describe('Access review (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    ({ app } = await createE2EApp());
  });

  afterAll(async () => {
    await app.close();
  });

  const cookieFor = async (role: UserRole): Promise<string> =>
    `access_token=${await app
      .get(JwtService)
      .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' })}`;

  const others = Object.values(UserRole).filter(
    (role) => role !== UserRole.SUPERADMIN,
  );

  it('refuses a caller with no session', async () => {
    for (const route of ROUTES) {
      await request(app.getHttpServer()).get(route).expect(401);
    }
  });

  it.each(others)('%s is refused (403) on both routes', async (role) => {
    const cookie = await cookieFor(role);
    for (const route of ROUTES) {
      await request(app.getHttpServer())
        .get(`${route}?status=deleted`)
        .set('Cookie', cookie)
        .expect(403);
    }
  });

  it.each([
    ['an unknown status', 'status=deleted'],
    ['a malformed role id', 'roleId=not-a-uuid'],
    ['an unknown filter', 'email=x'],
  ])('admits the Admin, then refuses %s (400)', async (_, query) => {
    const cookie = await cookieFor(UserRole.SUPERADMIN);
    for (const route of ROUTES) {
      await request(app.getHttpServer())
        .get(`${route}?${query}`)
        .set('Cookie', cookie)
        .expect(400);
    }
  });

  it('refuses a page beyond the bound on the listing (400)', async () => {
    await request(app.getHttpServer())
      .get('/api/access-review?size=101')
      .set('Cookie', await cookieFor(UserRole.SUPERADMIN))
      .expect(400);
  });
});

import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { App } from 'supertest/types';
import { UserRole } from '../src/generated/prisma/client';
import { createE2EApp } from './e2e-app';

const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';

/**
 * Contract test for per-user restrictions (UPR-1): who may reach the routes and what the pipes
 * refuse. As in the audit-log e2e, the database does not run under the Jest VM: a malformed
 * parameter tells the guard's 403 from the pipe's 400, so no read or write ever runs here. The
 * reads and writes are covered by the service unit tests and the disposable-database check.
 */
describe('User restrictions (e2e)', () => {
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
    const server = app.getHttpServer();
    await request(server).get(`/api/users/${MEMBER}/restrictions`).expect(401);
    await request(server).put(`/api/users/${MEMBER}/restrictions`).expect(401);
    await request(server).get(`/api/users/${MEMBER}/permissions`).expect(401);
  });

  it.each(others)('%s is refused (403) on every route', async (role) => {
    const server = app.getHttpServer();
    const cookie = await cookieFor(role);
    await request(server)
      .get('/api/users/not-a-uuid/restrictions')
      .set('Cookie', cookie)
      .expect(403);
    await request(server)
      .put('/api/users/not-a-uuid/restrictions')
      .set('Cookie', cookie)
      .send({ restrictions: 'x' })
      .expect(403);
    await request(server)
      .get('/api/users/not-a-uuid/permissions')
      .set('Cookie', cookie)
      .expect(403);
  });

  it('admits the Admin, then refuses a malformed id (400)', async () => {
    const server = app.getHttpServer();
    const cookie = await cookieFor(UserRole.SUPERADMIN);
    await request(server)
      .get('/api/users/not-a-uuid/restrictions')
      .set('Cookie', cookie)
      .expect(400);
    await request(server)
      .get('/api/users/not-a-uuid/permissions')
      .set('Cookie', cookie)
      .expect(400);
  });

  it.each([
    ['no list', {}],
    ['a list that is not one', { restrictions: 'leads' }],
    [
      'an unknown module',
      { restrictions: [{ module: 'payroll', deny: ['view'] }] },
    ],
    [
      'an unknown action',
      { restrictions: [{ module: 'leads', deny: ['fly'] }] },
    ],
    [
      'an unknown scope',
      { restrictions: [{ module: 'leads', maxScope: 'EVERYONE' }] },
    ],
    [
      'an unknown field',
      { restrictions: [{ module: 'leads', deny: ['edit'], grant: ['view'] }] },
    ],
  ])('admits the Admin, then refuses %s (400)', async (_, payload) => {
    await request(app.getHttpServer())
      .put(`/api/users/${MEMBER}/restrictions`)
      .set('Cookie', await cookieFor(UserRole.SUPERADMIN))
      .send(payload)
      .expect(400);
  });
});

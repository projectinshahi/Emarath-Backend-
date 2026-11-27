import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  DisabledStorageService,
  STORAGE_DISABLED_MESSAGE,
} from '../src/storage/disabled-storage.service';
import { createE2EApp, E2EAgent } from './e2e-app';

/*
  A hosted server without file storage (ADR-0106): every Documents route and the profile-picture
  upload answer 503 with one message, after authentication and before any file is read or row
  written; every other route is untouched. No database is needed: the guard answers first.
*/
const DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '11111111-1111-1111-1111-111111111111';

describe('without file storage', () => {
  let app: INestApplication<App>;
  let api: E2EAgent;

  beforeAll(async () => {
    ({ app, api } = await createE2EApp(
      undefined,
      undefined,
      undefined,
      new DisabledStorageService(),
    ));
  });

  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['GET /api/documents', () => api.get('/api/documents')],
    ['GET /api/documents/:id', () => api.get(`/api/documents/${DOCUMENT_ID}`)],
    [
      'PATCH /api/documents/:id',
      () => api.patch(`/api/documents/${DOCUMENT_ID}`).send({ title: 'x' }),
    ],
    [
      'DELETE /api/documents/:id',
      () => api.delete(`/api/documents/${DOCUMENT_ID}`),
    ],
    [
      'POST /api/documents/bulk/delete',
      () => api.post('/api/documents/bulk/delete').send({ ids: [DOCUMENT_ID] }),
    ],
    [
      'POST /api/documents',
      () =>
        api
          .post('/api/documents')
          .field('title', 'Contract')
          .attach('file', Buffer.from('%PDF-1.4'), 'contract.pdf'),
    ],
    [
      'POST /api/users/:id/avatar',
      () =>
        api
          .post(`/api/users/${USER_ID}/avatar`)
          .attach('file', Buffer.from('png'), 'me.png'),
    ],
  ])('refuses %s with 503 and says why', async (_route, call) => {
    const response = await call();
    expect(response.status).toBe(503);
    expect((response.body as { message: string }).message).toBe(
      STORAGE_DISABLED_MESSAGE,
    );
  });

  it('still answers 401 to a caller without a session', async () => {
    await request(app.getHttpServer()).get('/api/documents').expect(401);
  });

  it('leaves the routes that store no file alone', async () => {
    await request(app.getHttpServer()).get('/api/health').expect(200);
    // Past every guard to the validation pipe: a lead without a name is a 400, not a 503.
    await api.post('/api/leads').send({}).expect(400);
  });
});

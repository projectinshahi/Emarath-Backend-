import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../src/app.module';
import { authContextMiddleware } from '../src/auth/auth-context.middleware';
import { rejectForeignOrigins } from '../src/auth/origin-check.middleware';
import type { AppConfig } from '../src/config/configuration';
import { UserRole } from '../src/generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import {
  PERMISSION_GUARD_MODE,
  PermissionGuardMode,
} from '../src/permissions/permissions.guard';

/** A supertest agent that carries the session cookie on every request it makes. */
export type E2EAgent = ReturnType<typeof request.agent>;

/** Who the contract tests act as. No such user row has to exist — see below. */
const E2E_USER_ID = '11111111-1111-1111-1111-111111111111';

/**
 * Answers the guard's per-request account lookup (SEC-04) with a live account and no role link,
 * whatever the token names: there is no database here. Only the guard's statement is answered, the
 * one raw query that joins the account to its named role; every other `$queryRaw` reaches Prisma
 * as before. Returns the stub, so a spec can make the account vanish (`[]`), give it a linked
 * role's grants, or make the lookup fail. The lookup's filter is covered by the guard's unit spec
 * and, against PostgreSQL, by the scratch validation.
 */
export function stubLiveAccounts(moduleRef: TestingModule) {
  const prisma = moduleRef.get(PrismaService);
  const queryRaw = prisma.$queryRaw.bind(prisma) as (
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
  return jest
    .spyOn(prisma, '$queryRaw')
    .mockImplementation(((query: TemplateStringsArray, ...values: unknown[]) =>
      Array.isArray(query) &&
      query.join('').includes('LEFT JOIN roles r ON r.id = u.role_id')
        ? Promise.resolve([
            { baseRole: null, roleDeletedAt: null, permissions: [] },
          ])
        : queryRaw(query, ...values)) as never);
}

/**
 * The app as `main.ts` assembles it — global prefix, cookie parser, per-request auth
 * store, validation pipe — plus an agent already holding a signed session.
 *
 * The session is the point. `JwtAuthGuard` is registered as an APP_GUARD and reads the
 * `access_token` cookie, and Nest runs guards before pipes: a request with no cookie is
 * a 401 from the guard and never reaches the validation these specs exist to test. The
 * token is minted by the app's own JwtService, so it carries the issuer, audience and
 * expiry the guard verifies, and SUPERADMIN clears the `@Roles` gates on the bulk and
 * row-action routes.
 *
 * Nothing here touches the database: the guard reads the claims off the token, its account
 * lookup is stubbed (`stubLiveAccounts`), and CurrentUserService resolves the claims from the
 * per-request store, so the user id need not exist. That matters, because the Prisma driver
 * adapter does not run under the Jest VM (see STATUS.md) — every assertion in these specs is
 * resolved by a guard or a pipe.
 */
export async function createE2EApp(
  role: UserRole = UserRole.SUPERADMIN,
  // The permission check runs observing only, as shipped, unless a spec asks to enforce (ADR-0102).
  permissionMode?: PermissionGuardMode,
  // An in-memory stand-in for PrismaService, for a spec whose routes read and write rows. It must
  // answer `$queryRaw`, which the account lookup is stubbed over.
  prisma?: object,
  // The file storage in place of the environment's (local here), e.g. none (ADR-0106).
  storage?: StorageService,
): Promise<{
  app: INestApplication<App>;
  api: E2EAgent;
  account: ReturnType<typeof stubLiveAccounts>;
}> {
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (permissionMode) {
    builder.overrideProvider(PERMISSION_GUARD_MODE).useValue(permissionMode);
  }
  if (prisma) builder.overrideProvider(PrismaService).useValue(prisma);
  if (storage) builder.overrideProvider(StorageService).useValue(storage);
  const moduleRef = await builder.compile();
  const account = stubLiveAccounts(moduleRef);

  const app: INestApplication<App> = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.use(
    rejectForeignOrigins(
      moduleRef.get(ConfigService).getOrThrow<AppConfig>('app').corsOrigin,
    ),
  );
  app.use(cookieParser());
  app.use(authContextMiddleware);
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.init();

  const token = await moduleRef
    .get(JwtService)
    .signAsync({ sub: E2E_USER_ID, role, team: 'Sales' });
  const api = request
    .agent(app.getHttpServer())
    .set('Cookie', `access_token=${token}`);

  return { app, api, account };
}

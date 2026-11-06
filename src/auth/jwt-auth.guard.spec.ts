import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { JwtService } from '@nestjs/jwt';
import { TokenExpiredError } from '@nestjs/jwt';
import { JwtAuthGuard } from './jwt-auth.guard';
import { authContext } from './auth-context';
import type { CurrentUser } from './current-user';
import { UserRole } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import {
  effectivePermissions,
  grantToRow,
  ROLE_PERMISSION_SELECT,
} from '../permissions/effective-permissions';

const USER_ID = '0b8a4c56-3d1e-4f2a-9b7c-5e6d7f8a9b0c';
const MANAGER_ID = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

/** The lookup's row for a live account with no role link. */
const UNLINKED = { baseRole: null, roleDeletedAt: null, permissions: [] };

function makeGuard(
  opts: { isPublic?: boolean; verify?: jest.Mock; queryRaw?: jest.Mock } = {},
) {
  const getAllAndOverride = jest.fn().mockReturnValue(opts.isPublic ?? false);
  const verifyAsync = opts.verify ?? jest.fn();
  const queryRaw = opts.queryRaw ?? jest.fn().mockResolvedValue([UNLINKED]);
  const reflector = { getAllAndOverride } as unknown as Reflector;
  const jwt = { verifyAsync } as unknown as JwtService;
  const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
  return {
    guard: new JwtAuthGuard(jwt, reflector, prisma),
    verifyAsync,
    queryRaw,
  };
}

/** The lookup's SQL (each bound value shown as `$`, whitespace collapsed) and its values. */
function lookupOf(queryRaw: jest.Mock): { sql: string; values: unknown[] } {
  const [strings, ...values] = queryRaw.mock.calls[0] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  return { sql: strings.join('$').replace(/\s+/g, ' '), values };
}

function ctx(cookies: Record<string, string> = {}) {
  const request: { cookies: Record<string, string>; user?: CurrentUser } = {
    cookies,
  };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { context, request };
}

describe('JwtAuthGuard (AUTH-01.4)', () => {
  it('allows a @Public() route without a token', async () => {
    const { guard, verifyAsync, queryRaw } = makeGuard({ isPublic: true });
    const { context } = ctx();
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(verifyAsync).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('rejects a protected route with no token (AC1)', async () => {
    const { guard, queryRaw } = makeGuard({ isPublic: false });
    const { context } = ctx({});
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('rejects an invalid/expired/tampered token (AC4)', async () => {
    const verify = jest.fn().mockRejectedValue(new Error('bad signature'));
    const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
    const { context } = ctx({ access_token: 'x.y.z' });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('rejects an expired token before looking the account up', async () => {
    const verify = jest
      .fn()
      .mockRejectedValue(new TokenExpiredError('jwt expired', new Date(0)));
    const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
    const { context, request } = ctx({ access_token: 'old' });
    await expect(guard.canActivate(context)).rejects.toThrow(
      'Invalid or expired session.',
    );
    expect(queryRaw).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it('accepts a valid token and attaches { id, role } to request + store (AC2)', async () => {
    const verify = jest.fn().mockResolvedValue({
      sub: USER_ID,
      role: UserRole.SALES_AGENT,
    });
    const { guard, verifyAsync, queryRaw } = makeGuard({
      isPublic: false,
      verify,
    });
    const { context, request } = ctx({ access_token: 'good' });

    const storeUser = await authContext.run({}, async () => {
      const ok = await guard.canActivate(context);
      expect(ok).toBe(true);
      return authContext.getStore()?.user;
    });

    // A token without a team claim (pre-AUTH-02.1) resolves team to null. An account with no
    // role link holds its internal role's default permissions (B2A / ADR-0102).
    const expected = {
      id: USER_ID,
      role: UserRole.SALES_AGENT,
      team: null,
      permissions: effectivePermissions({ role: UserRole.SALES_AGENT }),
    };
    expect(request.user).toEqual(expected);
    expect(storeUser).toEqual(expected);
    expect(verifyAsync).toHaveBeenCalledWith('good', {
      issuer: 'emarath-api',
      audience: 'emarath-app',
    });
    // An absent claim must still filter on "no team": undefined would drop the condition.
    expect(lookupOf(queryRaw).values).toEqual([
      USER_ID,
      UserRole.SALES_AGENT,
      null,
    ]);
  });

  it("carries the token's team claim onto the resolved user (AUTH-02.1)", async () => {
    const verify = jest.fn().mockResolvedValue({
      sub: MANAGER_ID,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    });
    const { guard } = makeGuard({ isPublic: false, verify });
    const { context, request } = ctx({ access_token: 'good' });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual({
      id: MANAGER_ID,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
      permissions: effectivePermissions({ role: UserRole.SALES_MANAGER }),
    });
  });

  it("attaches the linked role's stored grants, read in the same statement (B2A)", async () => {
    const stored = [
      grantToRow({ module: 'leads', actions: ['view'], scope: 'TEAM' }),
    ];
    const queryRaw = jest.fn().mockResolvedValue([
      {
        baseRole: UserRole.SALES_MANAGER,
        roleDeletedAt: null,
        permissions: stored,
      },
    ]);
    const verify = jest.fn().mockResolvedValue({
      sub: MANAGER_ID,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    });
    const { guard } = makeGuard({ isPublic: false, verify, queryRaw });
    const { context, request } = ctx({ access_token: 'good' });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(request.user?.permissions).toEqual({
      leads: { actions: ['view'], scope: 'TEAM' },
    });
  });

  it('falls back to the internal role defaults when the linked role is deleted (B2A)', async () => {
    const queryRaw = jest.fn().mockResolvedValue([
      {
        baseRole: UserRole.SALES_MANAGER,
        roleDeletedAt: new Date('2026-11-06T00:00:00Z'),
        permissions: [
          grantToRow({ module: 'leads', actions: ['view'], scope: 'TEAM' }),
        ],
      },
    ]);
    const verify = jest.fn().mockResolvedValue({
      sub: MANAGER_ID,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    });
    const { guard } = makeGuard({ isPublic: false, verify, queryRaw });
    const { context, request } = ctx({ access_token: 'good' });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user?.permissions).toEqual(
      effectivePermissions({ role: UserRole.SALES_MANAGER }),
    );
  });

  it('rejects a well-signed token missing the sub/role claims', async () => {
    const verify = jest.fn().mockResolvedValue({ sub: USER_ID });
    const { guard } = makeGuard({ isPublic: false, verify });
    const { context } = ctx({ access_token: 'good' });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  describe('the account behind the token (SEC-04)', () => {
    const claims = {
      sub: MANAGER_ID,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    };

    it('looks up a live account that still has the claimed role and team, in one statement', async () => {
      const verify = jest.fn().mockResolvedValue(claims);
      const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
      const { context } = ctx({ access_token: 'good' });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(queryRaw).toHaveBeenCalledTimes(1);
      const { sql, values } = lookupOf(queryRaw);
      expect(values).toEqual([MANAGER_ID, UserRole.SALES_MANAGER, 'Sales']);
      expect(sql).toContain(
        'FROM users u LEFT JOIN roles r ON r.id = u.role_id',
      );
      expect(sql).toContain(
        'WHERE u.id = $::uuid AND u.role = $::"UserRole" AND u.team IS NOT DISTINCT FROM $ ' +
          'AND u.is_active AND u.deleted_at IS NULL',
      );
    });

    it('reads every grant column the stored-grant select names', async () => {
      const verify = jest.fn().mockResolvedValue(claims);
      const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
      await guard.canActivate(ctx({ access_token: 'good' }).context);
      const { sql } = lookupOf(queryRaw);
      for (const field of Object.keys(ROLE_PERMISSION_SELECT)) {
        expect(sql).toContain(`'${field}', p.`);
      }
    });

    it('requires no team on the account when the token carries none', async () => {
      const verify = jest.fn().mockResolvedValue({
        sub: USER_ID,
        role: UserRole.SALES_AGENT,
        team: null,
      });
      const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
      await guard.canActivate(ctx({ access_token: 'good' }).context);
      // IS NOT DISTINCT FROM null matches only an account without a team, as `team: null` did.
      const { sql, values } = lookupOf(queryRaw);
      expect(values[2]).toBeNull();
      expect(sql).toContain('u.team IS NOT DISTINCT FROM $');
    });

    // Deleted, deactivated, unknown, or since given another role or team: the lookup's filter
    // matches none of them, so each is the same no-row answer.
    it('rejects the token when no live account matches it, and attaches nobody', async () => {
      const verify = jest.fn().mockResolvedValue(claims);
      const queryRaw = jest.fn().mockResolvedValue([]);
      const { guard } = makeGuard({ isPublic: false, verify, queryRaw });
      const { context, request } = ctx({ access_token: 'good' });

      const storeUser = await authContext.run({}, async () => {
        await expect(guard.canActivate(context)).rejects.toThrow(
          new UnauthorizedException('Invalid session.'),
        );
        return authContext.getStore()?.user;
      });
      expect(request.user).toBeUndefined();
      expect(storeUser).toBeUndefined();
    });

    it('refuses a token on the request after its account is deactivated', async () => {
      const verify = jest.fn().mockResolvedValue(claims);
      const queryRaw = jest
        .fn()
        .mockResolvedValueOnce([UNLINKED])
        .mockResolvedValueOnce([]);
      const { guard } = makeGuard({ isPublic: false, verify, queryRaw });

      await expect(
        guard.canActivate(ctx({ access_token: 'same' }).context),
      ).resolves.toBe(true);
      await expect(
        guard.canActivate(ctx({ access_token: 'same' }).context),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(queryRaw).toHaveBeenCalledTimes(2);
    });

    it('fails closed when the lookup fails', async () => {
      const verify = jest.fn().mockResolvedValue(claims);
      const outage = new Error('database unreachable');
      const queryRaw = jest.fn().mockRejectedValue(outage);
      const { guard } = makeGuard({ isPublic: false, verify, queryRaw });
      const { context, request } = ctx({ access_token: 'good' });

      await expect(guard.canActivate(context)).rejects.toBe(outage);
      expect(request.user).toBeUndefined();
    });

    it.each([
      ['an id that is not a UUID', { ...claims, sub: 'user-1' }],
      ['a role that does not exist', { ...claims, role: 'OWNER' }],
      ['a role that is not a string', { ...claims, role: { not: 'QC' } }],
      ['a team that is not a string', { ...claims, team: { not: 'Sales' } }],
    ])(
      'rejects a signed token with %s before it reaches the query',
      async (_label, payload) => {
        const verify = jest.fn().mockResolvedValue(payload);
        const { guard, queryRaw } = makeGuard({ isPublic: false, verify });
        await expect(
          guard.canActivate(ctx({ access_token: 'odd' }).context),
        ).rejects.toThrow(new UnauthorizedException('Invalid session.'));
        expect(queryRaw).not.toHaveBeenCalled();
      },
    );
  });
});

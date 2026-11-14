import {
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import type { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import type { RefreshTokenService } from './refresh-token.service';
import type { PasswordResetService } from './password-reset.service';
import type { MailerService } from './mailer.service';
import { UserRole } from '../generated/prisma/client';
import { effectivePermissions } from '../permissions/effective-permissions';

const PASSWORD = 'Correct-horse-1';
const HASH = bcrypt.hashSync(PASSWORD, 10);
const USER_ROW = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Emarath Admin',
  email: 'admin@emarath.local',
  role: UserRole.SUPERADMIN as UserRole,
  team: null as string | null,
  isActive: true,
  passwordHash: HASH,
};

function makeService(row: typeof USER_ROW | null, mailEnabled = true) {
  const findFirst = jest.fn().mockResolvedValue(row);
  // Login and the reset request look the address up case-insensitively, as rows to choose from.
  const findMany = jest.fn().mockResolvedValue(row ? [row] : []);
  const update = jest.fn().mockResolvedValue(row);
  // The named role's grants, read once the password has passed (B2A / ADR-0102). No role link here.
  const findUniqueOrThrow = jest.fn().mockResolvedValue({ orgRole: null });
  const signAsync = jest.fn().mockResolvedValue('signed.jwt.token');
  const issue = jest.fn().mockResolvedValue('raw-refresh-token');
  const verify = jest.fn();
  const rotate = jest.fn().mockResolvedValue('rotated-refresh-token');
  const revokeFamily = jest.fn().mockResolvedValue(undefined);
  const revokeByRawToken = jest.fn().mockResolvedValue(undefined);
  const revokeAllForUser = jest.fn().mockResolvedValue(undefined);
  const issueFor = jest.fn().mockResolvedValue('raw-reset-token');
  const consume = jest.fn().mockResolvedValue(USER_ROW.id);
  const sendPasswordReset = jest.fn().mockResolvedValue(undefined);
  // A reset's new hash and its history are one array transaction (AUD-01).
  const auditCreateMany = jest.fn();
  const prisma = {
    user: { findFirst, findMany, update, findUniqueOrThrow },
    auditEvent: { createMany: auditCreateMany },
    $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
  } as unknown as PrismaService;
  const jwt = { signAsync } as unknown as JwtService;
  const refreshTokens = {
    issue,
    verify,
    rotate,
    revokeFamily,
    revokeByRawToken,
    revokeAllForUser,
  } as unknown as RefreshTokenService;
  const passwordResets = {
    issueFor,
    consume,
  } as unknown as PasswordResetService;
  const mailer = {
    sendPasswordReset,
    enabled: mailEnabled,
  } as unknown as MailerService;
  const config = {
    getOrThrow: jest.fn().mockReturnValue({
      provider: 'log',
      resendApiKey: null,
      from: 'Emarath <no-reply@emarath.local>',
      webAppUrl: 'http://localhost:3000',
    }),
  } as unknown as ConfigService;
  return {
    service: new AuthService(
      prisma,
      jwt,
      refreshTokens,
      passwordResets,
      mailer,
      config,
    ),
    findFirst,
    findMany,
    update,
    findUniqueOrThrow,
    signAsync,
    issue,
    verify,
    rotate,
    revokeFamily,
    revokeByRawToken,
    revokeAllForUser,
    issueFor,
    consume,
    sendPasswordReset,
    auditCreateMany,
  };
}

const dto = (over: Partial<{ email: string; password: string }> = {}) => ({
  email: 'admin@emarath.local',
  password: PASSWORD,
  ...over,
});

describe('AuthService.login (AUTH-01.2/01.3)', () => {
  it('issues an access token AND a refresh token with the basic profile, no hash (AC1/AC5)', async () => {
    const { service, signAsync, issue } = makeService(USER_ROW);
    const result = await service.login(dto(), { userAgent: 'jest-agent' });

    expect(result.accessToken).toBe('signed.jwt.token');
    expect(result.refreshToken).toBe('raw-refresh-token');
    expect(result.user).toEqual({
      id: USER_ROW.id,
      name: USER_ROW.name,
      email: USER_ROW.email,
      role: UserRole.SUPERADMIN,
      // No role link: the internal role's defaults, today's access (B2A / ADR-0102).
      permissions: effectivePermissions({ role: UserRole.SUPERADMIN }),
      // The coordinated mode the frontend follows (P1); shadow as shipped.
      permissionMode: 'shadow',
    });
    expect(result.user).not.toHaveProperty('passwordHash');
    // The access token carries the team claim (AUTH-02.1 / ADR-0030 §4) — null here.
    expect(signAsync).toHaveBeenCalledWith({
      sub: USER_ROW.id,
      role: UserRole.SUPERADMIN,
      team: null,
    });
    // A new family (undefined familyId) — this device's session.
    expect(issue).toHaveBeenCalledWith(USER_ROW.id, undefined, 'jest-agent');
  });

  it("puts a manager's team into the access token (AUTH-02.1)", async () => {
    const { service, signAsync } = makeService({
      ...USER_ROW,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    });
    await service.login(dto());
    expect(signAsync).toHaveBeenCalledWith({
      sub: USER_ROW.id,
      role: UserRole.SALES_MANAGER,
      team: 'Sales',
    });
  });

  it('rejects a wrong password with a generic error and issues no tokens (AC2)', async () => {
    const { service, signAsync, issue } = makeService(USER_ROW);
    await expect(service.login(dto({ password: 'wrong' }))).rejects.toThrow(
      new UnauthorizedException('Invalid email or password.'),
    );
    expect(signAsync).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it('rejects an unknown email with the same generic error (AC2, no enumeration)', async () => {
    const { service } = makeService(null);
    await expect(
      service.login(dto({ email: 'nobody@emarath.local' })),
    ).rejects.toThrow(new UnauthorizedException('Invalid email or password.'));
  });

  it('rejects a disabled account with the same generic error (AC4)', async () => {
    const { service } = makeService({ ...USER_ROW, isActive: false });
    await expect(service.login(dto())).rejects.toThrow(
      new UnauthorizedException('Invalid email or password.'),
    );
  });

  // Regression: a phone keyboard's "Admin@…" was a 401 for the account stored as "admin@…".
  it('signs in an email typed with different capitals', async () => {
    const { service, findMany, issue } = makeService(USER_ROW);

    await service.login(dto({ email: 'Admin@Emarath.local' }));

    expect(findMany).toHaveBeenCalledWith({
      where: {
        email: { equals: 'Admin@Emarath.local', mode: 'insensitive' },
        deletedAt: null,
      },
      select: expect.any(Object) as unknown,
    });
    expect(issue).toHaveBeenCalledWith(USER_ROW.id, undefined, undefined);
  });

  it('prefers the exact address over a case-only twin', async () => {
    const { service, findMany, issue } = makeService(USER_ROW);
    const twin = {
      ...USER_ROW,
      id: '22222222-2222-2222-2222-222222222222',
      email: 'Admin@emarath.local',
    };
    findMany.mockResolvedValue([twin, USER_ROW]);

    await service.login(dto());

    expect(issue).toHaveBeenCalledWith(USER_ROW.id, undefined, undefined);
  });

  // Regression: the case-insensitive lookup is ILIKE, so "%@domain" matched an arbitrary account
  // and signed in as it with that account's password, no address needed.
  it.each(['%@emarath.local', '_____@emarath.local'])(
    'never signs in an account the lookup matched only as a pattern (%s)',
    async (pattern) => {
      const { service, findMany, signAsync, issue } = makeService(USER_ROW);
      findMany.mockResolvedValue([USER_ROW]);
      const compare = jest.spyOn(bcrypt, 'compare');

      await expect(
        service.login(dto({ email: pattern, password: PASSWORD })),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid email or password.'),
      );

      // The password is still checked, against the equaliser rather than the matched account.
      expect(compare).toHaveBeenCalledTimes(1);
      expect(compare.mock.calls[0][1]).not.toBe(HASH);
      expect(signAsync).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
      compare.mockRestore();
    },
  );

  it('makes one lookup whatever the outcome, so an unknown address costs what a known one does', async () => {
    const known = makeService(USER_ROW);
    await known.service.login(dto());
    const unknown = makeService(null);
    await expect(
      unknown.service.login(dto({ email: 'nobody@emarath.local' })),
    ).rejects.toThrow(UnauthorizedException);

    for (const { findMany, findFirst } of [known, unknown]) {
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findFirst).not.toHaveBeenCalled();
    }
    // The grants are read only after the password passed (B2A), so a refusal costs the same.
    expect(known.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    expect(unknown.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe('AuthService.refresh (AUTH-01.3)', () => {
  const PUBLIC = {
    id: USER_ROW.id,
    name: USER_ROW.name,
    email: USER_ROW.email,
    role: USER_ROW.role,
  };
  // The refresh query also selects team (AUTH-02.1) so the rotated token carries it, and the
  // named role with its grants (B2A / ADR-0102) — none here.
  const ROW = { ...PUBLIC, team: 'Sales', orgRole: null };

  it('rotates the refresh token and mints a fresh access token (AC3)', async () => {
    const { service, findFirst, verify, rotate, signAsync } =
      makeService(USER_ROW);
    verify.mockResolvedValue({
      id: 'tok1',
      userId: USER_ROW.id,
      familyId: 'fam1',
    });
    findFirst.mockResolvedValue(ROW);

    const result = await service.refresh('raw', 'jest-agent');

    expect(verify).toHaveBeenCalledWith('raw');
    expect(rotate).toHaveBeenCalledWith(
      { id: 'tok1', userId: USER_ROW.id, familyId: 'fam1' },
      'jest-agent',
    );
    expect(result.accessToken).toBe('signed.jwt.token');
    expect(result.refreshToken).toBe('rotated-refresh-token');
    expect(result.user).toEqual({
      ...PUBLIC,
      permissions: effectivePermissions({ role: USER_ROW.role }),
      permissionMode: 'shadow',
    });
    expect(signAsync).toHaveBeenCalledWith({
      sub: USER_ROW.id,
      role: USER_ROW.role,
      team: 'Sales',
    });
  });

  it('propagates rejection of an invalid/expired/reused token (AC4)', async () => {
    const { service, verify, rotate } = makeService(USER_ROW);
    verify.mockRejectedValue(new UnauthorizedException('Invalid session.'));

    await expect(service.refresh('bad')).rejects.toThrow(
      new UnauthorizedException('Invalid session.'),
    );
    expect(rotate).not.toHaveBeenCalled();
  });

  it('revokes the family and refuses to rotate when the user is gone/disabled', async () => {
    const { service, findFirst, verify, rotate, revokeFamily } =
      makeService(USER_ROW);
    verify.mockResolvedValue({
      id: 'tok1',
      userId: USER_ROW.id,
      familyId: 'fam1',
    });
    findFirst.mockResolvedValue(null); // disabled or deleted since issue

    await expect(service.refresh('raw')).rejects.toThrow(
      new UnauthorizedException('Invalid session.'),
    );
    expect(revokeFamily).toHaveBeenCalledWith('fam1');
    expect(rotate).not.toHaveBeenCalled();
  });
});

describe('AuthService.logout (AUTH-01.5)', () => {
  it('revokes the presented token’s family (AC1/AC4)', async () => {
    const { service, revokeByRawToken } = makeService(USER_ROW);
    await service.logout('raw-refresh');
    expect(revokeByRawToken).toHaveBeenCalledWith('raw-refresh');
  });

  it('is a no-op when no token is presented (idempotent, never fails)', async () => {
    const { service, revokeByRawToken } = makeService(USER_ROW);
    await expect(service.logout(undefined)).resolves.toBeUndefined();
    expect(revokeByRawToken).not.toHaveBeenCalled();
  });
});

describe('AuthService sign-in and sign-out audit (ADR-0100)', () => {
  const CLIENT = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (jest)' };
  type Row = {
    entityType: string;
    entityId: string;
    leadId: string | null;
    action: string;
    actorType: string;
    actorId: string | null;
    source: string;
    metadata: Record<string, unknown>;
  };
  const rowsOf = (createMany: jest.Mock): Row[] =>
    (createMany.mock.calls as [{ data: Row[] }][]).flatMap(
      ([args]) => args.data,
    );

  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('records a successful sign-in on the account, by the account, with its IP and browser', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);

    await service.login(dto(), CLIENT);

    expect(rowsOf(auditCreateMany)).toEqual([
      {
        entityType: 'USER',
        entityId: USER_ROW.id,
        leadId: null,
        action: 'LOGIN',
        actorType: 'USER',
        actorId: USER_ROW.id,
        source: 'auth.login',
        before: undefined,
        after: undefined,
        metadata: { ip: CLIENT.ip, userAgent: CLIENT.userAgent },
      },
    ]);
  });

  it('records a wrong password on a real account as LOGIN_FAILED by an anonymous caller', async () => {
    const { service, auditCreateMany, issue } = makeService(USER_ROW);

    await expect(
      service.login(dto({ password: 'wrong' }), CLIENT),
    ).rejects.toThrow(new UnauthorizedException('Invalid email or password.'));

    expect(issue).not.toHaveBeenCalled();
    const rows = rowsOf(auditCreateMany);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityType: 'USER',
      entityId: USER_ROW.id,
      action: 'LOGIN_FAILED',
      actorType: 'ANONYMOUS',
      actorId: null,
      source: 'auth.login',
      metadata: { ...CLIENT, reason: 'INVALID_PASSWORD' },
    });
  });

  it('records a deactivated account’s attempt with the reason, even with the right password', async () => {
    const { service, auditCreateMany } = makeService({
      ...USER_ROW,
      isActive: false,
    });

    await expect(service.login(dto(), CLIENT)).rejects.toThrow(
      new UnauthorizedException('Invalid email or password.'),
    );

    expect(rowsOf(auditCreateMany)).toEqual([
      expect.objectContaining({
        action: 'LOGIN_FAILED',
        actorType: 'ANONYMOUS',
        metadata: { ...CLIENT, reason: 'ACCOUNT_INACTIVE' },
      }),
    ]);
  });

  it('keeps nothing the caller typed: no password and no address in any event', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);

    await service.login(dto(), CLIENT);
    await expect(
      service.login(dto({ password: 'Typed-Secret-9' }), CLIENT),
    ).rejects.toThrow(UnauthorizedException);

    const written = JSON.stringify(rowsOf(auditCreateMany));
    expect(written).not.toContain(PASSWORD);
    expect(written).not.toContain('Typed-Secret-9');
    expect(written).not.toContain(USER_ROW.email);
    expect(written).not.toContain('raw-refresh-token');
    expect(written).not.toContain('signed.jwt.token');
  });

  // Owner decision O8 (2026-11-05): an address that names no account goes to the server log only.
  it('logs an unknown address’s attempt to the server log with the caller but never the address', async () => {
    const { service, auditCreateMany } = makeService(null);

    await expect(
      service.login(
        dto({ email: 'nobody@emarath.local', password: 'Typed-Secret-9' }),
        CLIENT,
      ),
    ).rejects.toThrow(new UnauthorizedException('Invalid email or password.'));

    expect(auditCreateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String((warn.mock.calls as unknown[][])[0][0]);
    expect(line).toContain(CLIENT.ip);
    expect(line).toContain(CLIENT.userAgent);
    expect(line).not.toContain('nobody@emarath.local');
    expect(line).not.toContain('Typed-Secret-9');
  });

  // A refused sign-in on a real account must answer no slower than one on an unknown address
  // (AC2), so the 401 never waits for its audit write.
  it('answers a refused sign-in without waiting for its audit write', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);
    auditCreateMany.mockReturnValue(new Promise(() => undefined));

    await expect(
      service.login(dto({ password: 'wrong' }), CLIENT),
    ).rejects.toThrow(UnauthorizedException);
    expect(auditCreateMany).toHaveBeenCalledTimes(1);
  });

  it('still signs in when the LOGIN event cannot be written, and logs the failure', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);
    auditCreateMany.mockRejectedValue(new Error('audit table unavailable'));

    await expect(service.login(dto(), CLIENT)).resolves.toMatchObject({
      accessToken: 'signed.jwt.token',
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('LOGIN (auth.login) was not recorded'),
    );
  });

  it('keeps the generic 401 when the LOGIN_FAILED event cannot be written', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);
    auditCreateMany.mockRejectedValue(new Error('audit table unavailable'));

    await expect(
      service.login(dto({ password: 'wrong' }), CLIENT),
    ).rejects.toThrow(new UnauthorizedException('Invalid email or password.'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('LOGIN_FAILED (auth.login) was not recorded'),
    );
  });

  it('keeps at most 512 characters of a user agent', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);

    await service.login(dto(), { ip: CLIENT.ip, userAgent: 'x'.repeat(5000) });

    expect(rowsOf(auditCreateMany)[0].metadata.userAgent).toBe('x'.repeat(512));
  });

  it('records the absence of an IP or browser as null rather than omitting it', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);

    await service.login(dto());

    expect(rowsOf(auditCreateMany)[0].metadata).toEqual({
      ip: null,
      userAgent: null,
    });
  });

  it('records a sign-out on the account whose session it ended', async () => {
    const { service, revokeByRawToken, auditCreateMany } =
      makeService(USER_ROW);
    revokeByRawToken.mockResolvedValue(USER_ROW.id);

    await service.logout('raw-refresh', CLIENT);

    expect(rowsOf(auditCreateMany)).toEqual([
      expect.objectContaining({
        entityType: 'USER',
        entityId: USER_ROW.id,
        action: 'LOGOUT',
        actorType: 'USER',
        actorId: USER_ROW.id,
        source: 'auth.logout',
        metadata: CLIENT,
      }),
    ]);
  });

  it('records no sign-out when the token ended no live session', async () => {
    const { service, revokeByRawToken, auditCreateMany } =
      makeService(USER_ROW);
    revokeByRawToken.mockResolvedValue(null);

    await service.logout('already-ended', CLIENT);
    await service.logout(undefined, CLIENT);

    expect(auditCreateMany).not.toHaveBeenCalled();
  });

  it('still signs out when the LOGOUT event cannot be written', async () => {
    const { service, revokeByRawToken, auditCreateMany } =
      makeService(USER_ROW);
    revokeByRawToken.mockResolvedValue(USER_ROW.id);
    auditCreateMany.mockRejectedValue(new Error('audit table unavailable'));

    await expect(
      service.logout('raw-refresh', CLIENT),
    ).resolves.toBeUndefined();
    expect(revokeByRawToken).toHaveBeenCalledWith('raw-refresh');
  });
});

describe('AuthService.requestPasswordReset (AUTH-03.1)', () => {
  it('issues a token and emails a link for a known active account (AC1)', async () => {
    const { service, issueFor, sendPasswordReset } = makeService(USER_ROW);
    await service.requestPasswordReset('admin@emarath.local');

    expect(issueFor).toHaveBeenCalledWith(USER_ROW.id);
    // The link points at the frontend with the raw token, url-encoded.
    expect(sendPasswordReset).toHaveBeenCalledWith({
      to: USER_ROW.email,
      resetUrl: 'http://localhost:3000/reset-password?token=raw-reset-token',
    });
  });

  it('does nothing and still resolves for an unknown email (AC2, no enumeration)', async () => {
    const { service, issueFor, sendPasswordReset } = makeService(null);
    await expect(
      service.requestPasswordReset('nobody@emarath.local'),
    ).resolves.toBeUndefined();
    expect(issueFor).not.toHaveBeenCalled();
    expect(sendPasswordReset).not.toHaveBeenCalled();
  });

  it('refuses with a clear 503 before any lookup when email is not set up, issuing no token', async () => {
    const { service, findFirst, findMany, issueFor, sendPasswordReset } =
      makeService(USER_ROW, false);
    const refused = service.requestPasswordReset('admin@emarath.local');
    await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(refused).rejects.toThrow(/Ask an administrator/);
    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
    expect(issueFor).not.toHaveBeenCalled();
    expect(sendPasswordReset).not.toHaveBeenCalled();
  });

  it('only targets active, non-deleted accounts', async () => {
    const { service, findMany } = makeService(USER_ROW);
    await service.requestPasswordReset('admin@emarath.local');
    const where = (findMany.mock.calls as unknown[][])[0][0] as {
      where: Record<string, unknown>;
    };
    expect(where.where).toMatchObject({
      email: { equals: 'admin@emarath.local', mode: 'insensitive' },
      deletedAt: null,
      isActive: true,
    });
  });

  it('finds the account for an email typed with different capitals', async () => {
    const { service, findMany, issueFor } = makeService(USER_ROW);

    await service.requestPasswordReset('Admin@Emarath.local');

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(issueFor).toHaveBeenCalledWith(USER_ROW.id);
  });

  // Regression: "%@domain" (ILIKE wildcards) sent a reset email to an arbitrary account.
  it('never emails an account the lookup matched only as a pattern', async () => {
    const { service, findMany, issueFor, sendPasswordReset } =
      makeService(USER_ROW);
    findMany.mockResolvedValue([USER_ROW]);

    await expect(
      service.requestPasswordReset('%@emarath.local'),
    ).resolves.toBeUndefined();

    expect(issueFor).not.toHaveBeenCalled();
    expect(sendPasswordReset).not.toHaveBeenCalled();
  });
});

describe('AuthService.resetPassword (AUTH-03.1)', () => {
  it('spends the token, stores a new hash and revokes all sessions (AC3/AC5)', async () => {
    const { service, consume, update, revokeAllForUser } =
      makeService(USER_ROW);

    await service.resetPassword('raw-reset-token', 'new-strong-password');

    expect(consume).toHaveBeenCalledWith('raw-reset-token');
    const args = (update.mock.calls as unknown[][])[0][0] as {
      where: { id: string };
      data: { passwordHash: string };
    };
    expect(args.where).toEqual({ id: USER_ROW.id });
    // The stored value is a bcrypt hash of the new password, never the plaintext.
    expect(args.data.passwordHash).not.toBe('new-strong-password');
    expect(
      bcrypt.compareSync('new-strong-password', args.data.passwordHash),
    ).toBe(true);
    expect(revokeAllForUser).toHaveBeenCalledWith(USER_ROW.id);
  });

  it('rejects when the token is invalid/used/expired (AC4) and never writes', async () => {
    const { service, consume, update, revokeAllForUser } =
      makeService(USER_ROW);
    consume.mockRejectedValue(
      new UnauthorizedException('Invalid or expired reset link.'),
    );

    await expect(
      service.resetPassword('bad-token', 'new-strong-password'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(update).not.toHaveBeenCalled();
    expect(revokeAllForUser).not.toHaveBeenCalled();
  });

  it('refuses a reset for an account gone/disabled since the link was issued', async () => {
    const { service, findFirst, update } = makeService(USER_ROW);
    findFirst.mockResolvedValue(null); // deleted or disabled

    await expect(
      service.resetPassword('raw-reset-token', 'new-strong-password'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(update).not.toHaveBeenCalled();
  });

  it('records the reset with the account as its own actor, and never the hash (AUD-01)', async () => {
    const { service, auditCreateMany } = makeService(USER_ROW);

    await service.resetPassword('raw-reset-token', 'new-strong-password');

    expect(auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entityType: 'USER',
          entityId: USER_ROW.id,
          leadId: null,
          action: 'PASSWORD_RESET',
          actorType: 'USER',
          actorId: USER_ROW.id,
          source: 'auth.reset-password',
        }),
      ],
    });
    expect(JSON.stringify(auditCreateMany.mock.calls)).not.toMatch(
      /\$2[aby]\$|new-strong-password/,
    );
  });

  it('records nothing for a refused reset (AUD-01)', async () => {
    const { service, consume, auditCreateMany } = makeService(USER_ROW);
    consume.mockRejectedValue(
      new UnauthorizedException('Invalid or expired reset link.'),
    );

    await expect(
      service.resetPassword('bad-token', 'new-strong-password'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(auditCreateMany).not.toHaveBeenCalled();
  });
});

import { ForbiddenException, Logger } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../generated/prisma/client';
import { Public } from '../auth/public.decorator';
import type { CurrentUser } from '../auth/current-user';
import { effectivePermissions } from './effective-permissions';
import { PermissionGuardMode, PermissionsGuard } from './permissions.guard';
import { RequirePermission, SelfService } from './require-permission.decorator';

class Fixture {
  @RequirePermission('leads', 'view')
  viewLeads() {}

  @RequirePermission('payments', 'edit')
  editPayments() {}

  @SelfService()
  ownPreferences() {}

  @Public()
  open() {}

  undeclared() {}
}

function contextFor(
  handler: keyof Fixture,
  user: CurrentUser | undefined,
): ExecutionContext {
  return {
    getHandler: () => Fixture.prototype[handler],
    getClass: () => Fixture,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

const agent: CurrentUser = {
  id: 'a',
  role: UserRole.SALES_AGENT,
  permissions: effectivePermissions({ role: UserRole.SALES_AGENT }),
};

describe('PermissionsGuard (B2A)', () => {
  const guard = (mode: PermissionGuardMode) =>
    new PermissionsGuard(new Reflector(), mode);

  describe('enforcing', () => {
    it('admits a granted permission', () => {
      expect(guard('enforce').canActivate(contextFor('viewLeads', agent))).toBe(
        true,
      );
    });

    it('refuses a permission the caller lacks', () => {
      expect(() =>
        guard('enforce').canActivate(contextFor('editPayments', agent)),
      ).toThrow(ForbiddenException);
    });

    it('refuses when the caller carries no permissions at all', () => {
      expect(() =>
        guard('enforce').canActivate(
          contextFor('viewLeads', { id: 'x', role: UserRole.SUPERADMIN }),
        ),
      ).toThrow(ForbiddenException);
    });

    it('refuses an undeclared route (fail closed)', () => {
      expect(() =>
        guard('enforce').canActivate(contextFor('undeclared', agent)),
      ).toThrow(ForbiddenException);
    });

    it('lets a public route and a self-service route through', () => {
      expect(guard('enforce').canActivate(contextFor('open', undefined))).toBe(
        true,
      );
      expect(
        guard('enforce').canActivate(contextFor('ownPreferences', agent)),
      ).toBe(true);
    });
  });

  describe('shadow (as shipped)', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => warn.mockRestore());

    it('refuses nothing, and logs what it would refuse by handler, never by URL', () => {
      expect(
        guard('shadow').canActivate(contextFor('editPayments', agent)),
      ).toBe(true);
      expect(guard('shadow').canActivate(contextFor('undeclared', agent))).toBe(
        true,
      );
      expect((warn.mock.calls as unknown[][]).map((call) => call[0])).toEqual([
        'Would refuse Fixture.editPayments for SALES_AGENT a: no payments.edit',
        'Would refuse Fixture.undeclared for SALES_AGENT a: the route declares no permission',
      ]);
    });

    it('logs nothing for an admitted request', () => {
      guard('shadow').canActivate(contextFor('viewLeads', agent));
      expect(warn).not.toHaveBeenCalled();
    });
  });
});

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ROLES_KEY } from './roles.decorator';
import type { CurrentUser } from './current-user';
import { UserRole } from '../generated/prisma/client';
import { hasSalesAccess } from './role-groups';
import { hasPermission } from '../permissions/effective-permissions';
import {
  PERMISSION_GUARD_ENFORCEMENT,
  PERMISSION_GUARD_MODE,
  type PermissionGuardMode,
} from '../permissions/permissions.guard';
import {
  REQUIRED_PERMISSION_KEY,
  RequiredPermission,
  SELF_SERVICE_KEY,
} from '../permissions/require-permission.decorator';

/** The methods that only read: the only ones the MIS rule can ever admit on a route without a list. */
const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Authorises a request against the @Roles() metadata (AUTH-02.2). Registered as an
 * APP_GUARD after JwtAuthGuard, so `request.user` is already populated. A route without
 * @Roles() is allowed for the sales roles (default-open — those are governed by data
 * scoping, not by role) and denied to every other role — the operational roles (ADR-0084) and
 * MIS (B2A / ADR-0102) — which reach only a route that names them, so no sales route opens to
 * them by omission. A route with
 * @Roles() admits only a listed role and 403s everyone else. That server
 * block is what actually enforces a restriction the UI merely hides (AC4): a role denial
 * is a 403 (you are known, you may not), distinct from scoping's 404 (you may not know it
 * exists).
 *
 * MIS (R1) is the one role decided by the coordinated mode (P1, A1): while the mode is shadow, as
 * shipped, MIS is refused on every route, exactly as before R1. When the mode enforces, MIS passes
 * a route whose list names it, a self-service route (its own preferences), or a read (GET/HEAD) of
 * a route without a list whose declared View/Export it holds, read through the same resolved
 * permissions the permission check uses. No other role's decision depends on the mode here.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    // The coordinated mode, the same token PermissionsGuard reads. A spec that builds the guard by
    // hand gets the shipped mode.
    @Inject(PERMISSION_GUARD_MODE)
    private readonly mode: PermissionGuardMode = PERMISSION_GUARD_ENFORCEMENT,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(
      ROLES_KEY,
      targets,
    );
    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: CurrentUser }>();
    const role = request.user?.role;
    const allowed =
      role === UserRole.MIS
        ? this.misMayEnter(targets, roles, request.method, request.user)
        : !roles || roles.length === 0
          ? // No user only on a @Public() route, which stays open as before.
            role === undefined || hasSalesAccess(role)
          : role !== undefined && roles.includes(role);
    if (!allowed) {
      throw new ForbiddenException(
        'You do not have permission to perform this action.',
      );
    }
    return true;
  }

  private misMayEnter(
    targets: Parameters<Reflector['getAllAndOverride']>[1],
    roles: UserRole[] | undefined,
    method: string,
    user: CurrentUser | undefined,
  ): boolean {
    // A1: no MIS access path while the coordinated mode is not enforcing.
    if (this.mode !== 'enforce') return false;
    if (roles && roles.length > 0) return roles.includes(UserRole.MIS);
    if (this.reflector.getAllAndOverride<boolean>(SELF_SERVICE_KEY, targets)) {
      return true;
    }
    if (!READ_METHODS.has(method)) return false;
    const required = this.reflector.getAllAndOverride<
      RequiredPermission | undefined
    >(REQUIRED_PERMISSION_KEY, targets);
    return (
      required !== undefined &&
      (required.action === 'view' || required.action === 'export') &&
      hasPermission(user?.permissions, required.module, required.action)
    );
  }
}

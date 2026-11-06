import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { CurrentUser } from '../auth/current-user';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { hasPermission } from './effective-permissions';
import {
  REQUIRED_PERMISSION_KEY,
  RequiredPermission,
  SELF_SERVICE_KEY,
} from './require-permission.decorator';

export type PermissionGuardMode = 'shadow' | 'enforce';

/** The DI token the guard's mode is provided under (AuthModule). */
export const PERMISSION_GUARD_MODE = 'PERMISSION_GUARD_MODE';

/**
 * Shipped observing only (B2A / ADR-0102). In `shadow` the guard decides every request and logs
 * each one it would refuse, but refuses none: no access changes until enforcement is approved, and
 * the log shows any account whose stored grants differ from its access before that switch. Moving
 * to `enforce` is a reviewed code change, never an environment setting.
 */
export const PERMISSION_GUARD_ENFORCEMENT: PermissionGuardMode = 'shadow';

/**
 * The module-permission check (B2A / ADR-0102), registered after RolesGuard, so it only ever
 * narrows what the role rules already allow. A public route and a self-service route pass. Any
 * other route needs its declared module action in the caller's effective permissions, and a route
 * that declares none is refused — fail closed — once enforcing. The coverage spec keeps every route
 * declared, so that refusal is a guard against a route added without one.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(PERMISSION_GUARD_MODE) private readonly mode: PermissionGuardMode,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean>(SELF_SERVICE_KEY, targets)) {
      return true;
    }

    const required = this.reflector.getAllAndOverride<
      RequiredPermission | undefined
    >(REQUIRED_PERMISSION_KEY, targets);
    const user = context
      .switchToHttp()
      .getRequest<Request & { user?: CurrentUser }>().user;
    if (
      required &&
      hasPermission(user?.permissions, required.module, required.action)
    ) {
      return true;
    }

    if (this.mode === 'enforce') {
      throw new ForbiddenException(
        'You do not have permission to perform this action.',
      );
    }
    // Names the route by its handler, never the URL, so no query string reaches the log.
    this.logger.warn(
      `Would refuse ${context.getClass().name}.${context.getHandler().name} for ` +
        `${user?.role ?? 'no user'} ${user?.id ?? ''}: ` +
        (required
          ? `no ${required.module}.${required.action}`
          : 'the route declares no permission'),
    );
    return true;
  }
}

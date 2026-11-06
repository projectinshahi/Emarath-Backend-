import { SetMetadata } from '@nestjs/common';
import {
  isOffered,
  PermissionAction,
  PermissionModule,
} from './permission-catalogue';

export const REQUIRED_PERMISSION_KEY = 'requiredPermission';
export const SELF_SERVICE_KEY = 'selfService';

export interface RequiredPermission {
  module: PermissionModule;
  action: PermissionAction;
}

/**
 * The module action a route needs (B2A / ADR-0102), checked by PermissionsGuard after the role
 * rules. A pair the catalogue does not offer fails when the controller loads, so a mistyped
 * declaration can never reach a running server.
 */
export function RequirePermission(
  module: PermissionModule,
  action: PermissionAction,
): MethodDecorator & ClassDecorator {
  if (!isOffered(module, action)) {
    throw new Error(
      `@RequirePermission('${module}', '${action}'): the catalogue does not offer it.`,
    );
  }
  return SetMetadata<string, RequiredPermission>(REQUIRED_PERMISSION_KEY, {
    module,
    action,
  });
}

/**
 * A route that serves only the caller's own data — saved filters, view preferences, their own tag
 * access — and so needs no module permission. The role rules still apply.
 */
export const SelfService = (): MethodDecorator & ClassDecorator =>
  SetMetadata(SELF_SERVICE_KEY, true);

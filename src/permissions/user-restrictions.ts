import type { EffectivePermissions } from './effective-permissions';
import {
  grantProblem,
  PERMISSION_ACTIONS,
  PERMISSION_CATALOGUE,
  type PermissionModule,
  type PermissionScope,
} from './permission-catalogue';

/**
 * A per-user restriction (client Q8: restrictions only, never more than the role allows): actions
 * taken away from one module, and an optional cap on its scope, where NONE removes the module.
 * Not read at runtime yet; where restrictions are stored is still open (Phase 4).
 */
export interface UserRestriction {
  module: string;
  deny?: readonly string[];
  maxScope?: string;
}

/** Narrowest first: assigned shipments, then created by or assigned to the user, then team, all. */
type Cap = PermissionScope | 'NONE';

export const SCOPE_WIDTH: Record<Cap, number> = {
  NONE: 0,
  ASSIGNED: 1,
  OWN: 2,
  TEAM: 3,
  ALL: 4,
};

/** Why a restriction cannot be stored, or null when it can. */
export function restrictionProblem(
  restriction: UserRestriction,
): string | null {
  if (!PERMISSION_CATALOGUE.some((e) => e.module === restriction.module)) {
    return `"${restriction.module}" is not a permission module.`;
  }
  for (const action of restriction.deny ?? []) {
    if (!(PERMISSION_ACTIONS as readonly string[]).includes(action)) {
      return `"${action}" is not a permission action.`;
    }
  }
  const scope = restriction.maxScope;
  if (scope !== undefined && !Object.hasOwn(SCOPE_WIDTH, scope)) {
    return `"${scope}" is not a data scope.`;
  }
  return null;
}

/** The widest scope `module` offers that is no wider than `cap`, if any (none within NONE). */
function offeredScopeWithin(
  module: PermissionModule,
  cap: Cap,
): PermissionScope | undefined {
  const offered: readonly PermissionScope[] =
    PERMISSION_CATALOGUE.find((e) => e.module === module)?.scopes ?? [];
  return offered
    .filter((scope) => SCOPE_WIDTH[scope] <= SCOPE_WIDTH[cap])
    .sort((a, b) => SCOPE_WIDTH[b] - SCOPE_WIDTH[a])[0];
}

/**
 * The role's permissions less the user's restrictions. Only ever takes away: a restriction on a
 * module the role lacks grants nothing, and a scope never widens. A malformed restriction removes
 * its module (fail closed), and so does a result the catalogue would refuse, such as Edit left
 * without View.
 */
export function applyRestrictions(
  role: EffectivePermissions,
  restrictions: readonly UserRestriction[],
): EffectivePermissions {
  const result: EffectivePermissions = {};
  for (const module of Object.keys(role) as PermissionModule[]) {
    const grant = role[module]!;
    const rules = restrictions.filter((rule) => rule.module === module);
    if (rules.some((rule) => restrictionProblem(rule) !== null)) continue;

    const denied = new Set(rules.flatMap((rule) => rule.deny ?? []));
    const actions = grant.actions.filter((action) => !denied.has(action));
    const cap = rules.reduce<Cap>(
      (narrowest, rule) =>
        rule.maxScope !== undefined &&
        SCOPE_WIDTH[rule.maxScope as Cap] < SCOPE_WIDTH[narrowest]
          ? (rule.maxScope as Cap)
          : narrowest,
      grant.scope,
    );
    const scope = offeredScopeWithin(module, cap);
    if (!scope || grantProblem({ module, actions, scope }) !== null) continue;

    result[module] = { actions, scope };
  }
  return result;
}

import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../generated/prisma/client';
import type { CurrentUser } from '../auth/current-user';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { RolesGuard } from '../auth/roles.guard';
import {
  admits,
  discoverRoutes,
  type Route,
} from '../../test/permissions/route-matrix';
import {
  type EffectivePermissions,
  effectivePermissions,
  grantToRow,
} from './effective-permissions';
import { grantProblem } from './permission-catalogue';
import { PermissionsGuard } from './permissions.guard';
import {
  REQUIRED_PERMISSION_KEY,
  type RequiredPermission,
} from './require-permission.decorator';
import {
  TARGET_CHANGES,
  TARGET_ROLE_PERMISSIONS,
} from './target-role-permissions';

/**
 * Phase 2 preparation (GRANT-SRC option A, ADR-0103 draft): today's grants against the proposed
 * target (`target-role-permissions.ts`), per module and per route, with today's role rules and the
 * permission check enforcing. Nothing at runtime reads the target: this only measures it. The
 * comparison is committed as `test/permissions/target-permission-diff.tsv`; regenerate it with
 *
 *   UPDATE_TARGET_DIFF=1 npx jest target-permission-diff
 */
const FILE = join(
  __dirname,
  '../../test/permissions/target-permission-diff.tsv',
);
const ROLES = Object.values(UserRole);
const reflector = new Reflector();
const ROUTES = discoverRoutes(join(__dirname, '..')).sort((a, b) =>
  a.label.localeCompare(b.label),
);

const today = (role: UserRole) => effectivePermissions({ role });

/** The target read the way the resolver reads a role's stored rows, catalogue check included. */
const target = (role: UserRole) =>
  effectivePermissions({
    role,
    orgRole: {
      baseRole: role,
      deletedAt: null,
      permissions: TARGET_ROLE_PERMISSIONS[role].map(grantToRow),
    },
  });

const isPublic = (route: Route) =>
  reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
    route.handler,
    route.controllerClass,
  ]) === true;

const declared = (route: Route) =>
  reflector.getAllAndOverride<RequiredPermission | undefined>(
    REQUIRED_PERMISSION_KEY,
    [route.handler, route.controllerClass],
  );

function rolesAdmit(route: Route, role: UserRole): boolean {
  const user: CurrentUser = { id: 'u', role, team: null };
  return admits(new RolesGuard(reflector, 'enforce'), route, user);
}

/** Admission with both guards enforcing, the way activation would run. */
function admitted(
  route: Route,
  role: UserRole,
  permissions: EffectivePermissions,
): boolean {
  const user: CurrentUser = { id: 'u', role, team: null, permissions };
  if (!admits(new RolesGuard(reflector, 'enforce'), route, user)) return false;
  return admits(new PermissionsGuard(reflector, 'enforce'), route, user);
}

const cellText = (grant?: { actions: readonly string[]; scope: string }) =>
  grant ? `${grant.actions.join(' ')} · ${grant.scope}` : '—';

function comparison(): string {
  const lines: string[] = ['# kind\tsubject\trole\ttoday\ttarget'];
  for (const role of ROLES) {
    const now = today(role);
    const next = target(role);
    const modules = [
      ...new Set([...Object.keys(now), ...Object.keys(next)]),
    ].sort() as (keyof EffectivePermissions)[];
    for (const module of modules) {
      const a = cellText(now[module]);
      const b = cellText(next[module]);
      if (a !== b) lines.push(['module', module, role, a, b].join('\t'));
    }
  }
  for (const route of ROUTES) {
    if (isPublic(route)) continue;
    for (const role of ROLES) {
      const a = admitted(route, role, today(role));
      const b = admitted(route, role, target(role));
      if (a !== b) {
        lines.push(
          ['route', route.label, role, a ? 'Y' : '-', b ? 'Y' : '-'].join('\t'),
        );
      }
    }
  }
  // A grant the target adds reaches a route only where the role rules already admit the role.
  // Each route below would also need a role-rule change: a separate decision, never automatic.
  for (const role of ROLES) {
    const now = today(role);
    const next = target(role);
    for (const route of ROUTES) {
      const need = declared(route);
      if (!need || isPublic(route)) continue;
      const gained =
        next[need.module]?.actions.includes(need.action) === true &&
        now[need.module]?.actions.includes(need.action) !== true;
      if (gained && !rolesAdmit(route, role)) {
        lines.push(
          [
            'needs-role-rule',
            route.label,
            role,
            `${need.module} · ${need.action}`,
            'refused by the role rules',
          ].join('\t'),
        );
      }
    }
  }
  return lines.join('\n') + '\n';
}

describe('Phase 2 target grants against today (GRANT-SRC preparation)', () => {
  it('passes the catalogue: the resolver keeps every target grant', () => {
    for (const role of ROLES) {
      for (const grant of TARGET_ROLE_PERMISSIONS[role]) {
        expect([role, grant.module, grantProblem(grant)]).toEqual([
          role,
          grant.module,
          null,
        ]);
      }
      expect(Object.keys(target(role)).sort()).toEqual(
        TARGET_ROLE_PERMISSIONS[role].map((grant) => grant.module).sort(),
      );
    }
  });

  it("changes only the listed cells: every other cell keeps today's grant", () => {
    for (const role of ROLES) {
      const changed = new Set<string>(
        TARGET_CHANGES.filter((c) => c.role === role).map((c) => c.module),
      );
      const now = today(role);
      const next = target(role);
      for (const module of new Set([
        ...Object.keys(now),
        ...Object.keys(next),
      ])) {
        if (changed.has(module)) continue;
        expect([
          role,
          module,
          next[module as keyof EffectivePermissions],
        ]).toEqual([role, module, now[module as keyof EffectivePermissions]]);
      }
    }
  });

  it('matches the committed comparison', () => {
    const actual = comparison();
    if (process.env.UPDATE_TARGET_DIFF === '1') writeFileSync(FILE, actual);
    expect(actual).toBe(readFileSync(FILE, 'utf8'));
  });
});

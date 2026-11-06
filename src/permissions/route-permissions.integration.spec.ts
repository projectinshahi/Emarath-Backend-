import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ForbiddenException, RequestMethod } from '@nestjs/common';
import type { ExecutionContext, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../generated/prisma/client';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { RolesGuard } from '../auth/roles.guard';
import type { CurrentUser } from '../auth/current-user';
import { DEFAULT_ROLE_PERMISSIONS } from './default-role-permissions';
import { effectivePermissions, grantToRow } from './effective-permissions';
import { grantProblem, PERMISSION_MODULES } from './permission-catalogue';
import { PermissionsGuard } from './permissions.guard';
import {
  REQUIRED_PERMISSION_KEY,
  RequiredPermission,
  SELF_SERVICE_KEY,
} from './require-permission.decorator';

/**
 * B2A (ADR-0102): every route the app serves, against the real @Roles(), @Public(),
 * @RequirePermission() and @SelfService() metadata and the real guards, for every internal role.
 * Discovered from the controller files, so a route added later is covered without anyone
 * remembering this spec, and the count is whatever the app serves today.
 *
 * Proves:
 *   - coverage: every non-public route declares exactly one module permission or self-service;
 *   - parity: with the default permissions, the permission check admits every route the role
 *     rules admit, for every role, so adding it changes no decision (it runs after RolesGuard and
 *     can only narrow, so nothing is widened either);
 *   - minimality: every default grant is used by a route its role reaches, apart from the View
 *     the catalogue requires beside another action;
 *   - the migration inserts exactly the default grants.
 */
type Route = {
  label: string;
  handler: (...args: unknown[]) => unknown;
  controllerClass: Type<unknown>;
};

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === 'generated' ? [] : controllerFiles(path);
    return entry.name.endsWith('.controller.ts') ? [path] : [];
  });
}

function discoverRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of controllerFiles(join(__dirname, '..'))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exports = require(file) as Record<string, unknown>;
    for (const value of Object.values(exports)) {
      if (typeof value !== 'function') continue;
      const base = Reflect.getMetadata(PATH_METADATA, value) as
        string | undefined;
      if (base === undefined) continue;
      const proto = (value as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as
          RequestMethod | undefined;
        if (method === undefined) continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
        routes.push({
          label: `${RequestMethod[method]} /api/${[base, path].filter((p) => p && p !== '/').join('/')}`,
          handler: handler as Route['handler'],
          controllerClass: value as Type<unknown>,
        });
      }
    }
  }
  return routes;
}

const reflector = new Reflector();
const rolesGuard = new RolesGuard(reflector);
const enforcing = new PermissionsGuard(reflector, 'enforce');
const ROUTES = discoverRoutes();
const ROLES = Object.values(UserRole);

const targets = (route: Route) => [route.handler, route.controllerClass];
const isPublic = (route: Route) =>
  reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets(route)) === true;
const isSelfService = (route: Route) =>
  reflector.getAllAndOverride<boolean>(SELF_SERVICE_KEY, targets(route)) ===
  true;
const requiredOf = (route: Route) =>
  reflector.getAllAndOverride<RequiredPermission | undefined>(
    REQUIRED_PERMISSION_KEY,
    targets(route),
  );

function admits(
  guard: { canActivate(context: ExecutionContext): boolean },
  route: Route,
  role: UserRole,
): boolean {
  const user: CurrentUser = {
    id: 'u',
    role,
    team: null,
    permissions: effectivePermissions({ role }),
  };
  const context = {
    getHandler: () => route.handler,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context);
  } catch (error) {
    if (error instanceof ForbiddenException) return false;
    throw error;
  }
}

describe('Route permission coverage (B2A)', () => {
  it('discovers the routes the app serves', () => {
    expect(ROUTES.length).toBeGreaterThan(0);
    expect(new Set(ROUTES.map((route) => route.label)).size).toBe(
      ROUTES.length,
    );
  });

  it('gives every non-public route exactly one declaration', () => {
    const wrong = ROUTES.filter(
      (route) =>
        !isPublic(route) &&
        Number(requiredOf(route) !== undefined) +
          Number(isSelfService(route)) !==
          1,
    ).map((route) => route.label);
    expect(wrong).toEqual([]);
  });

  it('declares nothing on a public route', () => {
    const declared = ROUTES.filter(
      (route) =>
        isPublic(route) &&
        (requiredOf(route) !== undefined || isSelfService(route)),
    ).map((route) => route.label);
    expect(declared).toEqual([]);
  });

  it('keeps self-service to the caller’s own preferences', () => {
    const selfService = ROUTES.filter(isSelfService)
      .map((route) => route.label)
      .sort();
    expect(selfService).toEqual(
      [
        'GET /api/saved-filters',
        'POST /api/saved-filters',
        'PATCH /api/saved-filters/:id',
        'DELETE /api/saved-filters/:id',
        'GET /api/tag-access/me',
        'GET /api/view-preferences/kanban-pins',
        'PUT /api/view-preferences/kanban-pins',
        'GET /api/view-preferences/lead-aging-thresholds',
        'PUT /api/view-preferences/lead-aging-thresholds',
        'GET /api/view-preferences/lead-first-response-settings',
        'PUT /api/view-preferences/lead-first-response-settings',
        'GET /api/view-preferences/:viewKey',
        'PUT /api/view-preferences/:viewKey',
      ].sort(),
    );
  });

  it('refuses an undeclared route once enforcing (fail closed)', () => {
    class Undeclared {
      handle = () => undefined;
    }
    const route: Route = {
      label: 'GET /api/undeclared',
      handler: new Undeclared().handle,
      controllerClass: Undeclared,
    };
    expect(admits(enforcing, route, UserRole.SUPERADMIN)).toBe(false);
  });
});

describe('Access parity with the default permissions (B2A)', () => {
  it('gives every role a default entry the catalogue accepts', () => {
    for (const role of ROLES) {
      for (const grant of DEFAULT_ROLE_PERMISSIONS[role]) {
        expect([role, grantProblem(grant)]).toEqual([role, null]);
      }
    }
  });

  it.each(ROLES)(
    '%s: the permission check admits every route the role rules admit',
    (role) => {
      const lost = ROUTES.filter(
        (route) =>
          admits(rolesGuard, route, role) && !admits(enforcing, route, role),
      ).map((route) => route.label);
      expect(lost).toEqual([]);
    },
  );

  it.each(ROLES)(
    '%s: holds no grant that no reachable route uses, apart from the View it requires',
    (role) => {
      const used = new Set(
        ROUTES.filter((route) => admits(rolesGuard, route, role))
          .map(requiredOf)
          .filter((required) => required !== undefined)
          .map((required) => `${required.module}.${required.action}`),
      );
      const unused = DEFAULT_ROLE_PERMISSIONS[role]
        .flatMap((grant) =>
          grant.actions.map((action) => `${grant.module}.${action}`),
        )
        .filter((pair) => !used.has(pair))
        .filter((pair) => {
          const [module, action] = pair.split('.');
          const grant = DEFAULT_ROLE_PERMISSIONS[role].find(
            (each) => each.module === module,
          );
          return !(action === 'view' && (grant?.actions.length ?? 0) > 1);
        });
      expect(unused).toEqual([]);
    },
  );

  it('admits MIS to the public routes only, through both checks together', () => {
    const reached = ROUTES.filter(
      (route) =>
        !isPublic(route) &&
        admits(rolesGuard, route, UserRole.MIS) &&
        admits(enforcing, route, UserRole.MIS),
    ).map((route) => route.label);
    expect(reached).toEqual([]);
    // Neither check opens a declared module route to it on its own.
    const declared = ROUTES.filter(
      (route) =>
        requiredOf(route) !== undefined &&
        (admits(rolesGuard, route, UserRole.MIS) ||
          admits(enforcing, route, UserRole.MIS)),
    ).map((route) => route.label);
    expect(declared).toEqual([]);
  });
});

describe('The role_permissions migration (B2A)', () => {
  const sql = readFileSync(
    join(
      __dirname,
      '../../prisma/migrations/20261106090100_role_permissions/migration.sql',
    ),
    'utf8',
  );

  it('inserts exactly the default grants', () => {
    const inserted = [
      ...sql.matchAll(
        /\('([A-Z_]+)', '([a-z-]+)', (true|false), (true|false), (true|false), (true|false), (true|false), (true|false), '([A-Z]+)'\)/g,
      ),
    ]
      .map((m) => m.slice(1).join(' '))
      .sort();
    const expected = Object.entries(DEFAULT_ROLE_PERMISSIONS)
      .flatMap(([role, grants]) =>
        grants.map((grant) => {
          const row = grantToRow(grant);
          return [
            role,
            row.module,
            row.canView,
            row.canCreate,
            row.canEdit,
            row.canDelete,
            row.canApprove,
            row.canExport,
            row.scope,
          ].join(' ');
        }),
      )
      .sort();
    expect(inserted).toEqual(expected);
  });

  it('checks the catalogue’s modules and scopes', () => {
    const modules = /"module" IN \(([^)]*)\)/.exec(sql)?.[1];
    expect(
      modules
        ?.split(',')
        .map((m) => m.trim().replace(/'/g, ''))
        .sort(),
    ).toEqual([...PERMISSION_MODULES].sort());
    expect(sql).toContain(`"scope" IN ('OWN', 'TEAM', 'ASSIGNED', 'ALL')`);
  });
});

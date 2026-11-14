import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../generated/prisma/client';
import type { CurrentUser } from '../auth/current-user';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { effectivePermissions } from './effective-permissions';
import { PermissionGuardMode, PermissionsGuard } from './permissions.guard';
import {
  admits,
  discoverRoutes,
  Route,
} from '../../test/permissions/route-matrix';

/**
 * The route-admission matrix (PH-0): for every route the app serves, every internal role and both
 * coordinated modes (P1), whether a request gets past the role rules and the permission check with
 * that role's resolved default permissions. The expected table is committed
 * (`test/permissions/route-admission.tsv`), so any change in who reaches what shows up as a diff of
 * that file in review. It is regenerated only on purpose:
 *
 *   UPDATE_ROUTE_ADMISSION=1 npx jest route-admission-matrix
 *
 * A cell is two characters, the shadow decision then the enforce decision: `Y` admitted, `-`
 * refused, `P` public (no session). Data scoping (404s) is beyond this table; the HTTP harness in
 * `test/harness/` covers it against a disposable database.
 */
const FILE = join(__dirname, '../../test/permissions/route-admission.tsv');
const MODES: readonly PermissionGuardMode[] = ['shadow', 'enforce'];
const ROLES = Object.values(UserRole);
const reflector = new Reflector();
const ROUTES = discoverRoutes(join(__dirname, '..')).sort((a, b) =>
  a.label.localeCompare(b.label),
);

const isPublic = (route: Route) =>
  reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
    route.handler,
    route.controllerClass,
  ]) === true;

function admitted(
  route: Route,
  role: UserRole,
  mode: PermissionGuardMode,
): boolean {
  const user: CurrentUser = {
    id: 'u',
    role,
    team: null,
    permissions: effectivePermissions({ role }),
  };
  if (!admits(new RolesGuard(reflector, mode), route, user)) return false;
  return (
    mode === 'shadow' ||
    admits(new PermissionsGuard(reflector, 'enforce'), route, user)
  );
}

function cell(route: Route, role: UserRole): string {
  if (isPublic(route)) return 'PP';
  return MODES.map((mode) => (admitted(route, role, mode) ? 'Y' : '-')).join(
    '',
  );
}

function table(): string {
  const rows = ROUTES.map((route) =>
    [route.label, ...ROLES.map((role) => cell(route, role))].join('\t'),
  );
  return [['# route', ...ROLES].join('\t'), ...rows].join('\n') + '\n';
}

describe('Route-admission matrix (PH-0)', () => {
  it('matches the committed table for every route, role and mode', () => {
    const actual = table();
    if (process.env.UPDATE_ROUTE_ADMISSION === '1') {
      writeFileSync(FILE, actual);
    }
    const expected = readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n');
    const expectedLines = new Set(expected.split('\n'));
    const actualLines = new Set(actual.split('\n'));
    const changed = {
      missing: [...expectedLines].filter((line) => !actualLines.has(line)),
      unexpected: [...actualLines].filter((line) => !expectedLines.has(line)),
    };
    expect(changed).toEqual({ missing: [], unexpected: [] });
  });

  it('covers the whole route inventory', () => {
    expect(new Set(ROUTES.map((route) => route.label)).size).toBe(
      ROUTES.length,
    );
    expect(ROUTES.length).toBeGreaterThan(0);
  });
});

import { readdirSync } from 'fs';
import { join } from 'path';
import { ForbiddenException, RequestMethod } from '@nestjs/common';
import type { ExecutionContext, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { CurrentUser } from '../../src/auth/current-user';

/**
 * Every route the app serves, read from the controller files' real decorator metadata, so a route
 * added later is covered without anyone remembering a list. Shared by the B2A coverage spec and the
 * route-admission matrix (Phase 0); lives under test/ so it never reaches the build.
 */
export type Route = {
  label: string;
  method: string;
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

export function discoverRoutes(srcRoot: string): Route[] {
  const routes: Route[] = [];
  for (const file of controllerFiles(srcRoot)) {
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
          method: RequestMethod[method],
          handler: handler as Route['handler'],
          controllerClass: value as Type<unknown>,
        });
      }
    }
  }
  return routes;
}

/** Whether `guard` lets `user` (none on a public route) through `route`; a 403 counts as no. */
export function admits(
  guard: { canActivate(context: ExecutionContext): boolean },
  route: Route,
  user: CurrentUser | undefined,
): boolean {
  const context = {
    getHandler: () => route.handler,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({
      getRequest: () => ({ user, method: route.method }),
    }),
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context);
  } catch (error) {
    if (error instanceof ForbiddenException) return false;
    throw error;
  }
}

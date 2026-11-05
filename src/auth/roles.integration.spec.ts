/* eslint-disable @typescript-eslint/unbound-method --
 * These specs pass controller methods to a Reflector purely to READ their @Roles()
 * metadata; the guard never invokes them, so the usual unbound-`this` hazard does not
 * apply. */
import { ForbiddenException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';
import type { CurrentUser } from './current-user';
import { UserRole } from '../generated/prisma/client';
import { ActivitiesController } from '../activities/activities.controller';
import { LeadsBulkController } from '../leads/bulk/leads-bulk.controller';
import { LeadRowActionsController } from '../leads/row-actions/leads-row-actions.controller';

/**
 * Integration of the real @Roles() decorators + RolesGuard + a real Reflector against the
 * actual controller handlers: proves the reassign routes deny an agent (AC4) and admit a
 * manager, and — just as important for scope — that an undecorated sibling route stays
 * open, so only the backlog-confirmed reassignment is gated. Since ADR-0100 it also pins the
 * administrator-only delete routes.
 */
type Handler = (...args: unknown[]) => unknown;

function contextFor(
  controllerClass: object,
  handler: Handler,
  user: CurrentUser,
): ExecutionContext {
  const request: { user?: CurrentUser } = { user };
  return {
    getHandler: () => handler,
    getClass: () => controllerClass,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

const manager: CurrentUser = {
  id: 'm',
  role: UserRole.SALES_MANAGER,
  team: 'Sales',
};
const agent: CurrentUser = {
  id: 'a',
  role: UserRole.SALES_AGENT,
  team: 'Sales',
};

describe('Reassignment role gate (AUTH-02.2, integration)', () => {
  const guard = new RolesGuard(new Reflector());

  it('403s a sales agent on POST /leads/bulk/reassign', () => {
    const context = contextFor(
      LeadsBulkController,
      LeadsBulkController.prototype.reassign,
      agent,
    );
    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });

  it('admits a manager on POST /leads/bulk/reassign', () => {
    const context = contextFor(
      LeadsBulkController,
      LeadsBulkController.prototype.reassign,
      manager,
    );
    expect(guard.canActivate(context)).toBe(true);
  });

  it('403s a sales agent on POST /leads/:id/reassign', () => {
    const context = contextFor(
      LeadRowActionsController,
      LeadRowActionsController.prototype.reassign,
      agent,
    );
    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });

  // Bulk delete served as this sibling until it became the administrator's (ADR-0100); archive is
  // the row action every sales role keeps.
  it('leaves an undecorated sibling (row archive) open to an agent — only reassign is gated', () => {
    const context = contextFor(
      LeadRowActionsController,
      LeadRowActionsController.prototype.archive,
      agent,
    );
    expect(guard.canActivate(context)).toBe(true);
  });
});

/**
 * Deletion is the administrator's alone (client "CRM Users and Permissions" §4, ADR-0100): the
 * lead routes (single and bulk) and the follow-up route each refuse every other role, the manager
 * included, while their undecorated siblings stay as they were.
 */
describe('Record deletion role gate (ADR-0100, integration)', () => {
  const guard = new RolesGuard(new Reflector());
  const admin: CurrentUser = { id: 's', role: UserRole.SUPERADMIN, team: null };
  const DELETES: [string, object, Handler][] = [
    [
      'DELETE /leads/:id',
      LeadRowActionsController,
      LeadRowActionsController.prototype.remove,
    ],
    [
      'POST /leads/bulk/delete',
      LeadsBulkController,
      LeadsBulkController.prototype.delete,
    ],
    [
      'DELETE /activities/:id',
      ActivitiesController,
      ActivitiesController.prototype.remove,
    ],
  ];

  describe.each(DELETES)('%s', (_label, controller, handler) => {
    it.each([agent, manager])('403s $role', (user) => {
      expect(() =>
        guard.canActivate(contextFor(controller, handler, user)),
      ).toThrow(ForbiddenException);
    });

    it('admits the administrator', () => {
      expect(guard.canActivate(contextFor(controller, handler, admin))).toBe(
        true,
      );
    });
  });

  it('leaves completing a follow-up open to an agent — only its delete is gated', () => {
    const context = contextFor(
      ActivitiesController,
      ActivitiesController.prototype.complete,
      agent,
    );
    expect(guard.canActivate(context)).toBe(true);
  });
});

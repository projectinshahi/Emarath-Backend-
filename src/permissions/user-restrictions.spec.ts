import { UserRole } from '../generated/prisma/client';
import { effectivePermissions } from './effective-permissions';
import { grantProblem, PERMISSION_MODULES } from './permission-catalogue';
import {
  applyRestrictions,
  restrictionProblem,
  type UserRestriction,
} from './user-restrictions';

const admin = effectivePermissions({ role: UserRole.SUPERADMIN });
const agent = effectivePermissions({ role: UserRole.SALES_AGENT });
const WIDTH = ['ASSIGNED', 'OWN', 'TEAM', 'ALL'];

describe('applyRestrictions (per-user restrictions, Phase 4 prep)', () => {
  it('leaves the role unchanged when there is no restriction', () => {
    expect(applyRestrictions(admin, [])).toEqual(admin);
    expect(applyRestrictions(agent, [])).toEqual(agent);
  });

  it('removes a denied action and keeps the rest', () => {
    const result = applyRestrictions(admin, [
      { module: 'leads', deny: ['delete', 'export'] },
    ]);
    expect(result.leads?.actions).toEqual(
      admin.leads?.actions.filter((a) => a !== 'delete' && a !== 'export'),
    );
    expect(result.leads?.scope).toBe(admin.leads?.scope);
  });

  it('removes the module when View is denied and other actions would be left without it', () => {
    const result = applyRestrictions(admin, [
      { module: 'leads', deny: ['view'] },
    ]);
    expect(result.leads).toBeUndefined();
  });

  it('keeps export-only Data Import / Export when View is denied there (CAT-1)', () => {
    const result = applyRestrictions(
      { 'data-import-export': { actions: ['view', 'export'], scope: 'OWN' } },
      [{ module: 'data-import-export', deny: ['view'] }],
    );
    expect(result['data-import-export']).toEqual({
      actions: ['export'],
      scope: 'OWN',
    });
  });

  it('removes the module when every action is denied or the scope is capped at NONE', () => {
    expect(
      applyRestrictions(admin, [
        { module: 'leads', deny: [...admin.leads!.actions] },
      ]).leads,
    ).toBeUndefined();
    expect(
      applyRestrictions(admin, [{ module: 'leads', maxScope: 'NONE' }]).leads,
    ).toBeUndefined();
  });

  it('narrows the scope to the widest one the module offers within the cap', () => {
    expect(
      applyRestrictions({ leads: { actions: ['view'], scope: 'ALL' } }, [
        { module: 'leads', maxScope: 'TEAM' },
      ]).leads?.scope,
    ).toBe('TEAM');
    // Leads offers no ASSIGNED scope: capping there leaves nothing.
    expect(
      applyRestrictions({ leads: { actions: ['view'], scope: 'ALL' } }, [
        { module: 'leads', maxScope: 'ASSIGNED' },
      ]).leads,
    ).toBeUndefined();
  });

  it('never widens a scope', () => {
    expect(
      applyRestrictions({ leads: { actions: ['view'], scope: 'OWN' } }, [
        { module: 'leads', maxScope: 'ALL' },
      ]).leads?.scope,
    ).toBe('OWN');
  });

  it('applies the narrowest of several restrictions on one module', () => {
    const result = applyRestrictions(
      { leads: { actions: ['view', 'edit'], scope: 'ALL' } },
      [
        { module: 'leads', maxScope: 'TEAM', deny: ['edit'] },
        { module: 'leads', maxScope: 'OWN' },
      ],
    );
    expect(result.leads).toEqual({ actions: ['view'], scope: 'OWN' });
  });

  it('grants nothing through a restriction on a module the role lacks', () => {
    const lacking = PERMISSION_MODULES.find((m) => agent[m] === undefined)!;
    const result = applyRestrictions(agent, [
      { module: lacking, maxScope: 'ALL' },
    ]);
    expect(result[lacking]).toBeUndefined();
    expect(result).toEqual(agent);
  });

  it.each<[string, UserRestriction]>([
    ['an unknown action', { module: 'leads', deny: ['fly'] }],
    ['an unknown scope', { module: 'leads', maxScope: 'toString' }],
  ])('fails closed on %s', (_, restriction) => {
    expect(restrictionProblem(restriction)).not.toBeNull();
    const result = applyRestrictions(admin, [restriction]);
    expect(result.leads).toBeUndefined();
    expect(Object.keys(result)).toHaveLength(Object.keys(admin).length - 1);
  });

  it('refuses a restriction on an unknown module without touching the rest', () => {
    expect(restrictionProblem({ module: 'nowhere' })).not.toBeNull();
    expect(
      applyRestrictions(admin, [{ module: 'nowhere', deny: ['view'] }]),
    ).toEqual(admin);
  });

  it('never exceeds the role and always yields grants the catalogue accepts', () => {
    const scopes = [undefined, 'NONE', 'ASSIGNED', 'OWN', 'TEAM', 'ALL'];
    const actions = ['view', 'create', 'edit', 'delete', 'approve', 'export'];
    for (const role of [admin, agent]) {
      for (const module of PERMISSION_MODULES) {
        for (const maxScope of scopes) {
          for (const deny of actions.map((a) => [a]).concat([[]])) {
            const result = applyRestrictions(role, [
              { module, deny, maxScope },
            ]);
            for (const m of Object.keys(
              result,
            ) as (typeof PERMISSION_MODULES)[number][]) {
              const granted = result[m]!;
              expect(role[m]).toBeDefined();
              expect(role[m]!.actions).toEqual(
                expect.arrayContaining([...granted.actions]),
              );
              expect(WIDTH.indexOf(granted.scope)).toBeLessThanOrEqual(
                WIDTH.indexOf(role[m]!.scope),
              );
              expect(grantProblem({ module: m, ...granted })).toBeNull();
            }
          }
        }
      }
    }
  });
});

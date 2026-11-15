import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, ValidateNested } from 'class-validator';
import { UserRole } from '../../generated/prisma/client';
import type { PermissionGuardMode } from '../../permissions/permissions.guard';
import {
  PERMISSION_ACTIONS,
  PERMISSION_MODULES,
  PERMISSION_SCOPES,
} from '../../permissions/permission-catalogue';

/** One module's grant on a custom role: the actions held and the data scope. */
export class RoleGrantDto {
  @IsIn(PERMISSION_MODULES, { message: 'module must be a permission module' })
  module!: string;

  @IsArray()
  @ArrayMaxSize(PERMISSION_ACTIONS.length)
  @IsIn(PERMISSION_ACTIONS, {
    each: true,
    message: 'actions must list permission actions',
  })
  actions!: string[];

  @IsIn(PERMISSION_SCOPES, { message: 'scope must be a data scope' })
  scope!: string;
}

/** The role's whole grant set: it replaces whatever was stored before. */
export class SetRoleGrantsDto {
  @IsArray()
  @ArrayMaxSize(PERMISSION_MODULES.length)
  @ValidateNested({ each: true })
  @Type(() => RoleGrantDto)
  grants!: RoleGrantDto[];
}

export interface RoleGrantCell {
  actions: string[];
  scope: string;
}

/** One module of a role's permission matrix. */
export interface RolePermissionModule {
  module: string;
  label: string;
  /** False for a module the client's matrix doesn't name (`documents`). */
  inClientSpec: boolean;
  offeredActions: string[];
  offeredScopes: string[];
  /** What a member of the role resolves to today; null when the role grants nothing here. */
  granted: RoleGrantCell | null;
  /** The base role's code default: the most a custom role may hold (O4). */
  baseDefault: RoleGrantCell | null;
  /** The client matrix's open (HOLD) parts for this base role and module. */
  openDecisions: string | null;
}

export interface RolePermissionsResponse {
  role: { id: string; name: string; builtIn: boolean; baseRole: UserRole };
  /** ROLE_GRANTS: the stored rows; DEFAULTS_NO_GRANTS: none stored, so the base role's defaults. */
  source: 'ROLE_GRANTS' | 'DEFAULTS_NO_GRANTS';
  editable: boolean;
  /** Why the matrix is read-only, when it is. */
  readOnlyReason: string | null;
  /** Grants are compared and logged in `shadow`, never refused; the route role rules decide access. */
  permissionEnforcement: PermissionGuardMode;
  modules: RolePermissionModule[];
}

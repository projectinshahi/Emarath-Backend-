import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  ValidateNested,
} from 'class-validator';
import { UserRole } from '../../generated/prisma/client';
import type { EffectivePermissions } from '../../permissions/effective-permissions';
import {
  PERMISSION_ACTIONS,
  PERMISSION_MODULES,
} from '../../permissions/permission-catalogue';
import type { UserRestriction } from '../../permissions/user-restrictions';

/** The caps a restriction may set: a data scope, or NONE to remove the module. */
export const RESTRICTION_SCOPES = ['NONE', 'ASSIGNED', 'OWN', 'TEAM', 'ALL'];

/** One module's restriction: actions taken away, and the widest scope left. */
export class UserRestrictionDto {
  @IsIn(PERMISSION_MODULES, { message: 'module must be a permission module' })
  module!: string;

  @IsArray()
  @ArrayMaxSize(PERMISSION_ACTIONS.length)
  @IsIn(PERMISSION_ACTIONS, {
    each: true,
    message: 'deny must list permission actions',
  })
  deny: string[] = [];

  @IsOptional()
  @IsIn(RESTRICTION_SCOPES, { message: 'maxScope must be a data scope' })
  maxScope?: string;
}

/** The whole set for one user: it replaces whatever was saved before. */
export class SetUserRestrictionsDto {
  @IsArray()
  @ArrayMaxSize(PERMISSION_MODULES.length)
  @ValidateNested({ each: true })
  @Type(() => UserRestrictionDto)
  restrictions!: UserRestrictionDto[];
}

export interface UserRestrictionsResponse {
  restrictions: UserRestriction[];
}

/**
 * What a member's access is made of, for the screen that shows it: the role's grants as the
 * resolver reads them today, the saved restrictions, and the result if they applied. Restrictions
 * are not enforced yet (`restrictionsEnforced: false`): access is the role's grants.
 */
export interface UserPermissionsResponse {
  baseRole: UserRole;
  role: { id: string; name: string; builtIn: boolean } | null;
  roleGrants: EffectivePermissions;
  restrictions: UserRestriction[];
  effective: EffectivePermissions;
  restrictionsEnforced: false;
}

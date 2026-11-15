import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import type { UserRole } from '../../generated/prisma/client';
import type { PermissionGuardMode } from '../../permissions/permissions.guard';

export const ACCESS_REVIEW_MAX_PAGE_SIZE = 100;
/** An offset is read and discarded row by row; the export is the way to read everyone. */
export const ACCESS_REVIEW_MAX_PAGE = 1000;
export const ACCESS_REVIEW_STATUSES = ['active', 'inactive'] as const;

/** The access review's filters, shared by the listing and the export. */
export class AccessReviewFiltersDto {
  /** Members whose account is active, or inactive; absent means both. */
  @IsOptional()
  @IsIn(ACCESS_REVIEW_STATUSES, {
    message: 'status must be active or inactive',
  })
  status?: (typeof ACCESS_REVIEW_STATUSES)[number];

  /** One role and the members linked to it. */
  @IsOptional()
  @IsUUID('all', { message: 'roleId must be a role id' })
  roleId?: string;
}

/** One page of members, oldest account first; the roles always come whole. */
export class ListAccessReviewDto extends AccessReviewFiltersDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(ACCESS_REVIEW_MAX_PAGE, {
    message: `page must be at most ${ACCESS_REVIEW_MAX_PAGE}`,
  })
  page: number = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(ACCESS_REVIEW_MAX_PAGE_SIZE, {
    message: `size must be at most ${ACCESS_REVIEW_MAX_PAGE_SIZE}`,
  })
  size: number = 25;
}

/** Where a role's or member's permissions come from, as the resolver decides it. */
export type PermissionSource =
  | 'ROLE_GRANTS'
  | 'DEFAULTS_NO_ROLE'
  | 'DEFAULTS_ROLE_REMOVED'
  | 'DEFAULTS_BASE_ROLE_DIFFERS'
  | 'DEFAULTS_NO_GRANTS';

export interface AccessGrant {
  actions: string[];
  scope: string | null;
}

/** One module of a role's or member's access. */
export interface ModuleAccess {
  module: string;
  moduleLabel: string;
  /**
   * What the role is configured to grant (for a member: before restrictions). Configuration, not
   * access: the scope is enforced nowhere, and data visibility follows the existing role rules.
   */
  roleConfigured: AccessGrant;
  /** Actions the module offers that the role configuration does not hold. */
  notGranted: string[];
  /** HOLD parts of the client matrix for this role and module, if any. */
  openDecisions: string | null;
  /** The reviewed GRANT-SRC target where it differs from today; not applied. */
  proposed: AccessGrant | null;
}

/** A member's module: the role configuration, the stored restriction, and two derived grants. */
export interface MemberModuleAccess extends ModuleAccess {
  /** The member's stored restriction for the module. Stored, not enforced. */
  storedRestriction: { deny: string[]; maxScope: string | null } | null;
  /** The role configuration less the stored restriction. Calculated only: NOT ENFORCED. */
  calculatedAfterRestrictions: AccessGrant;
  /**
   * What the shadow permission check compares this member's requests with (the role configuration;
   * restrictions are not part of it), and logs a miss without refusing. Empty when no request of the
   * member reaches that check. Not the member's access: `authoritativeAccessControl` decides that.
   */
  shadowBaseline: AccessGrant;
}

export interface RoleAccess {
  id: string;
  name: string;
  builtIn: boolean;
  baseRole: UserRole;
  status: 'LIVE';
  source: PermissionSource;
  modules: ModuleAccess[];
}

export interface MemberAccess {
  id: string;
  name: string;
  status: 'ACTIVE' | 'INACTIVE';
  lastLoginAt: string | null;
  baseRole: UserRole;
  role: {
    id: string;
    name: string;
    builtIn: boolean;
    status: 'LIVE' | 'REMOVED';
  } | null;
  source: PermissionSource;
  /** Why `shadowBaseline` is what it is. */
  shadowBaselineBasis: string;
  modules: MemberModuleAccess[];
}

/** What decides access today. The permissions in the review do not. */
export const AUTHORITATIVE_ACCESS_CONTROL =
  'Existing route role rules, workflow checks and role-based data scoping';

export interface AccessReviewResponse {
  generatedAt: string;
  permissionEnforcement: PermissionGuardMode;
  restrictionsEnforced: false;
  /** `hasPermission` reads module and action only, in either mode: no permission scope is enforced. */
  scopeEnforced: false;
  authoritativeAccessControl: typeof AUTHORITATIVE_ACCESS_CONTROL;
  roles: RoleAccess[];
  members: {
    items: MemberAccess[];
    total: number;
    page: number;
    size: number;
  };
}

import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { UserRole } from '../generated/prisma/client';
import { Roles } from '../auth/roles.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import {
  SetUserRestrictionsDto,
  UserPermissionsResponse,
  UserRestrictionsResponse,
} from './dto/user-restriction.dto';
import { UserRestrictionsService } from './user-restrictions.service';

/**
 * A team member's per-user restrictions (UPR-1) and the access they would leave. The Admin only,
 * like the rest of team-member administration. Restrictions are stored and audited but not yet
 * enforced: nothing here changes anyone's access.
 */
@Controller('users')
@Roles(UserRole.SUPERADMIN)
export class UserRestrictionsController {
  constructor(private readonly restrictions: UserRestrictionsService) {}

  @RequirePermission('user-management', 'view')
  @Get(':id/restrictions')
  async get(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UserRestrictionsResponse> {
    return { restrictions: await this.restrictions.get(id) };
  }

  @RequirePermission('user-management', 'edit')
  @Put(':id/restrictions')
  async set(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetUserRestrictionsDto,
  ): Promise<UserRestrictionsResponse> {
    return { restrictions: await this.restrictions.set(id, dto) };
  }

  @RequirePermission('user-management', 'view')
  @Get(':id/permissions')
  permissions(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UserPermissionsResponse> {
    return this.restrictions.permissions(id);
  }
}

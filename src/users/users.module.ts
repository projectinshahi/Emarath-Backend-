import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { TeamsController } from './teams.controller';
import { TeamsService } from './teams.service';
import { UserRestrictionsController } from './user-restrictions.controller';
import { UserRestrictionsService } from './user-restrictions.service';

/**
 * Team member administration (Settings → Users & Access), Teams and per-user restrictions included. PrismaModule and
 * AuthModule are both global, so `PrismaService`, `CurrentUserService` and `RefreshTokenService`
 * resolve without imports. Nothing is exported: no other module administers accounts.
 */
@Module({
  controllers: [UsersController, TeamsController, UserRestrictionsController],
  providers: [UsersService, TeamsService, UserRestrictionsService],
})
export class UsersModule {}

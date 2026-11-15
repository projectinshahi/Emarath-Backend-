import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { TeamsController } from './teams.controller';
import { TeamsService } from './teams.service';
import { UserRestrictionsController } from './user-restrictions.controller';
import { UserRestrictionsService } from './user-restrictions.service';
import { AccessReviewController } from './access-review.controller';
import { AccessReviewService } from './access-review.service';

/**
 * Team member administration (Settings → Users & Access), Teams, per-user restrictions and the
 * access review included. PrismaModule and
 * AuthModule are both global, so `PrismaService`, `CurrentUserService` and `RefreshTokenService`
 * resolve without imports. Nothing is exported: no other module administers accounts.
 */
@Module({
  controllers: [
    UsersController,
    TeamsController,
    UserRestrictionsController,
    AccessReviewController,
  ],
  providers: [
    UsersService,
    TeamsService,
    UserRestrictionsService,
    AccessReviewService,
  ],
})
export class UsersModule {}

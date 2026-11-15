import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { UserRole } from '../generated/prisma/client';
import { AuditedExport } from '../audit/audited-export';
import { Roles } from '../auth/roles.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { AccessReviewService } from './access-review.service';
import {
  AccessReviewFiltersDto,
  AccessReviewResponse,
  ListAccessReviewDto,
} from './dto/access-review.dto';

/**
 * The access review (Settings → Users & Access, client spec §4 / Q38): roles, members, stored
 * restrictions and what each would leave, as one page of JSON or the whole review as CSV. The
 * client's Admin only (role `SUPERADMIN`), enforced by the role guard before the service runs; MIS
 * and every other role are refused. Reads only.
 *
 * ACR-PERM: both routes declare `user-management · view`. The catalogue offers no Export on User and
 * Role Management, so the export cannot declare one; the role rule keeps it Admin-only whatever a
 * role's grants say. The spec trips when the catalogue gains that action, so the export moves to it.
 */
@Controller('access-review')
@Roles(UserRole.SUPERADMIN)
export class AccessReviewController {
  constructor(private readonly review: AccessReviewService) {}

  @RequirePermission('user-management', 'view')
  @Get()
  list(@Query() query: ListAccessReviewDto): Promise<AccessReviewResponse> {
    return this.review.list(query);
  }

  /** The whole filtered review as a CSV file, recorded once it has streamed. */
  @RequirePermission('user-management', 'view')
  @Get('export')
  @AuditedExport('users.access-review.export')
  export(
    @Query() query: AccessReviewFiltersDto,
    @Res() res: Response,
  ): Promise<number> {
    return this.review.exportCsv(query, res);
  }
}

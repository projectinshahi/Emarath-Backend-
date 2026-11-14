import { Controller, Get, Query } from '@nestjs/common';
import { UserRole } from '../generated/prisma/client';
import { Roles } from '../auth/roles.decorator';
import { AuditLogService } from './audit-log.service';
import {
  AuditLogFilterOptions,
  AuditLogListResponse,
  ListAuditLogDto,
} from './dto/audit-log.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { CurrentUserService } from '../auth/current-user';

/**
 * Settings → Users & Access → Audit Log (AUD-02). The Super Admin, and MIS read-only (R1; only when
 * the coordinated mode enforces), on every route, enforced by the role guard before the service
 * runs. Two reads and nothing else: there is no route that creates, edits or deletes an event.
 */
@Controller('audit/log')
@Roles(UserRole.SUPERADMIN, UserRole.MIS)
export class AuditLogController {
  constructor(
    private readonly log: AuditLogService,
    private readonly currentUser: CurrentUserService,
  ) {}

  @RequirePermission('audit-logs', 'view')
  @Get()
  async list(@Query() query: ListAuditLogDto): Promise<AuditLogListResponse> {
    return this.log.list(query, await this.currentUser.resolve());
  }

  @RequirePermission('audit-logs', 'view')
  @Get('filter-options')
  filterOptions(): Promise<AuditLogFilterOptions> {
    return this.log.filterOptions();
  }
}

import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AuditedExport } from './audited-export';
import { UserRole } from '../generated/prisma/client';
import { Roles } from '../auth/roles.decorator';
import { AuditLogService } from './audit-log.service';
import {
  AuditLogFilterOptions,
  AuditLogFiltersDto,
  AuditLogListResponse,
  ListAuditLogDto,
} from './dto/audit-log.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { CurrentUserService } from '../auth/current-user';

/**
 * Settings → Users & Access → Audit Log (AUD-02). The Super Admin, and MIS read-only (R1; only when
 * the coordinated mode enforces), on every route, enforced by the role guard before the service
 * runs. Reads and an export, nothing else: no route creates, edits or deletes an event.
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

  /**
   * The filtered log as a CSV file (spec §8.4), recorded once it has streamed. The client's Admin
   * only (role `SUPERADMIN`): MIS stays out in every mode while what it may see of the log is open
   * (AUD-M).
   *
   * AUD-EXP-COMPAT (temporary): it declares the listing's `audit-logs · view`, not `export`,
   * because no Admin grant holds Export yet (that waits for ADM-1); declaring `export` would refuse
   * the Admin once enforcement runs. Today every Admin-based role holds exactly View here, so this
   * admits no one `export` would refuse. `audit-log-export.spec.ts` fails as soon as an Admin grant
   * gains Export, and the declaration must then become `export`; it must also before a grant
   * editor ships or enforcement is activated (USER-MANAGEMENT-OPEN-DECISIONS.md).
   */
  @RequirePermission('audit-logs', 'view')
  @Get('export')
  @Roles(UserRole.SUPERADMIN)
  @AuditedExport('audit.log.export')
  async export(
    @Query() query: AuditLogFiltersDto,
    @Res() res: Response,
  ): Promise<number> {
    return this.log.exportCsv(query, await this.currentUser.resolve(), res);
  }

  @RequirePermission('audit-logs', 'view')
  @Get('filter-options')
  filterOptions(): Promise<AuditLogFilterOptions> {
    return this.log.filterOptions();
  }
}

import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { LeadsBulkService } from './leads-bulk.service';
import { Roles } from '../../auth/roles.decorator';
import { REASSIGN_ROLES, RECORD_DELETE_ROLES } from '../../auth/role-groups';
import {
  BulkActionResponse,
  BulkDeleteDto,
  BulkReassignDto,
} from './dto/bulk-actions.dto';
import { RequirePermission } from '../../permissions/require-permission.decorator';

/**
 * Bulk actions over selected leads (LEAD-09.1), under `/api/leads/bulk`.
 *
 * POST, not DELETE, for the delete action: it carries a body (the id set) and
 * returns a per-item result, which a DELETE body is not meant to do. Both return
 * 200 — they act on existing leads, they do not create a resource.
 */
@Controller('leads/bulk')
export class LeadsBulkController {
  constructor(private readonly service: LeadsBulkService) {}

  /**
   * POST /api/leads/bulk/reassign — reassign the selected leads to one agent.
   * Reassignment is a managers-and-admins tool (AUTH-02.2); other roles are 403'd here,
   * matching the hidden UI control.
   */
  @RequirePermission('leads', 'edit')
  @Post('reassign')
  @Roles(...REASSIGN_ROLES)
  @HttpCode(200)
  reassign(@Body() dto: BulkReassignDto): Promise<BulkActionResponse> {
    return this.service.reassign(dto);
  }

  /**
   * POST /api/leads/bulk/delete — permanently delete the selected leads; the administrator only
   * (ADR-0100), so no other role reaches the per-id checks.
   */
  @RequirePermission('leads', 'delete')
  @Post('delete')
  @Roles(...RECORD_DELETE_ROLES)
  @HttpCode(200)
  delete(@Body() dto: BulkDeleteDto): Promise<BulkActionResponse> {
    return this.service.delete(dto);
  }
}

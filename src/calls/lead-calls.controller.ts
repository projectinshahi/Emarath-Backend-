import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { CallLogService, LeadCallRow } from './call-log.service';

/**
 * The Lead Detail page's Call Log (3CX A1). Its own controller because the path sits under
 * `/leads`, not `/calls`; it has two segments, so the Leads module's `GET /leads/:id` never
 * takes it.
 */
@Controller()
export class LeadCallsController {
  constructor(private readonly log: CallLogService) {}

  /** GET /api/leads/:id/calls — the lead's calls, newest first (anyone who sees the lead). */
  @RequirePermission('leads', 'view')
  @Get('leads/:id/calls')
  forLead(@Param('id', ParseUUIDPipe) id: string): Promise<LeadCallRow[]> {
    return this.log.forLead(id);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { LeadsService } from './leads.service';
import {
  LeadActivity,
  LeadEditData,
  LeadListItem,
  LeadListResponse,
  LeadTimelineEvent,
} from './dto/lead-response.dto';
import { LeadFilterOptions } from './dto/lead-filter-options.dto';
import { CreateLeadDto } from './dto/create-lead.dto';
import {
  DuplicateCheckQueryDto,
  DuplicateCheckResponse,
  LeadDuplicateLinks,
} from './dto/lead-duplicates.dto';
import { ListLeadsQueryDto } from './dto/list-leads-query.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';

/** Thin by design: validation is the DTO's job, scoping the service's. */
@Controller('leads')
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  /**
   * GET /api/leads/filter-options — the scoped Source/Status/Assigned Agent
   * values the filter panel offers (LEAD-03.3). Declared before any future
   * `:id` route so the static segment is never captured as an id.
   */
  @RequirePermission('leads', 'view')
  @Get('filter-options')
  filterOptions(): Promise<LeadFilterOptions> {
    return this.leads.filterOptions();
  }

  /** GET /api/leads/assignable-agents — the Assigned field's options (LEAD-06.2). */
  @RequirePermission('leads', 'view')
  @Get('assignable-agents')
  assignableAgents(): Promise<{ id: string; name: string }[]> {
    return this.leads.assignableAgents();
  }

  /**
   * GET /api/leads/duplicate-check — the existing leads a new enquiry would duplicate, for the
   * New Lead form's warning (ADR-0092). Static segment, declared before every `:id` route.
   */
  @RequirePermission('leads', 'view')
  @Get('duplicate-check')
  duplicateCheck(
    @Query() query: DuplicateCheckQueryDto,
  ): Promise<DuplicateCheckResponse> {
    return this.leads.checkDuplicates(query);
  }

  /** GET /api/leads — one scoped page plus the total (LEAD-02.1). */
  @RequirePermission('leads', 'view')
  @Get()
  list(@Query() query: ListLeadsQueryDto): Promise<LeadListResponse> {
    return this.leads.list(query);
  }

  /** POST /api/leads — create a lead from the New Lead form (LEAD-06.1). */
  @RequirePermission('leads', 'create')
  @Post()
  create(@Body() dto: CreateLeadDto): Promise<LeadListItem> {
    return this.leads.create(dto);
  }

  /**
   * POST /api/leads/:id/pin — pin a lead for the current caller (ADR-0031). A
   * sub-resource, so the static routes above are never captured as an id. The
   * caller is resolved server-side; the body carries no user. Returns the lead
   * in its pinned state.
   */
  @RequirePermission('leads', 'view')
  @Post(':id/pin')
  pin(@Param('id', ParseUUIDPipe) id: string): Promise<LeadListItem> {
    return this.leads.setPinned(id, true);
  }

  /** DELETE /api/leads/:id/pin — unpin a lead for the current caller (ADR-0031). */
  @RequirePermission('leads', 'view')
  @Delete(':id/pin')
  unpin(@Param('id', ParseUUIDPipe) id: string): Promise<LeadListItem> {
    return this.leads.setPinned(id, false);
  }

  /**
   * GET /api/leads/:id/edit — the full editable record that prefills the Edit Lead
   * form (LEAD-06 edit mode). Two-segment path, so it never collides with the
   * single-segment static routes above. Scoped like the detail read.
   */
  @RequirePermission('leads', 'view')
  @Get(':id/edit')
  editData(@Param('id', ParseUUIDPipe) id: string): Promise<LeadEditData> {
    return this.leads.getForEdit(id);
  }

  /**
   * PUT /api/leads/:id — update a lead from the Edit Lead form (LEAD-06 edit mode).
   * Full replace: the form submits every field, so the same CreateLeadDto validates
   * both create and update. Scoped in the service — an out-of-scope id is a 404.
   */
  @RequirePermission('leads', 'edit')
  @Put(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateLeadDto,
  ): Promise<LeadListItem> {
    return this.leads.update(id, dto);
  }

  /**
   * GET /api/leads/:id/timeline — the Lead Detail drawer's activity feed (created,
   * assigned, notes, calls, status moves), scoped like the detail read → 404 out of
   * scope. Two-segment
   * path, declared before the single-segment `:id` so it is never taken as an id.
   */
  @RequirePermission('leads', 'view')
  @Get(':id/timeline')
  timeline(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<LeadTimelineEvent[]> {
    return this.leads.getTimeline(id);
  }

  /**
   * GET /api/leads/:id/duplicates — the lead it duplicates and the leads recorded as duplicates
   * of it (ADR-0092), scoped like the detail read → 404 out of scope. Two-segment path,
   * declared before the single-segment `:id`.
   */
  @RequirePermission('leads', 'view')
  @Get(':id/duplicates')
  duplicates(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<LeadDuplicateLinks> {
    return this.leads.getDuplicateLinks(id);
  }

  /**
   * GET /api/leads/:id/activities — the lead's follow-ups for the Lead Detail
   * drawer (ACT-03.2 / ACT-04.1), scoped like the detail read → 404 out of scope.
   * Two-segment path, declared before the single-segment `:id`.
   */
  @RequirePermission('leads', 'view')
  @Get(':id/activities')
  activities(@Param('id', ParseUUIDPipe) id: string): Promise<LeadActivity[]> {
    return this.leads.getActivities(id);
  }

  /**
   * GET /api/leads/:id — one scoped lead for the Lead Detail page. Declared last
   * so the static `:id`-shaped routes above are never captured as an id.
   */
  @RequirePermission('leads', 'view')
  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string): Promise<LeadListItem> {
    return this.leads.findById(id);
  }
}

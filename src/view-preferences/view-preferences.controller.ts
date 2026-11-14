import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ViewPreferencesService } from './view-preferences.service';
import {
  ColumnLayout,
  KanbanPins,
  SaveViewPreferenceDto,
  SetKanbanPinDto,
  AgingThresholds,
  SetAgingThresholdsDto,
  FirstResponseSettings,
  SetFirstResponseSettingsDto,
} from './dto/view-preference.dto';
import { SelfService } from '../permissions/require-permission.decorator';
import { Roles } from '../auth/roles.decorator';
import { SALES_MODULE_ROLES } from '../auth/role-groups';

/**
 * Per-user table layout endpoints (LEAD-05.1), under `/api/view-preferences`.
 *
 * Generic on the view (`:viewKey`) so the Leads Manage Columns drawer and, later,
 * the Activities/Kanban ones share one contract. Thin by design: the DTO validates
 * the layout, the service scopes it to the caller.
 */
@Controller('view-preferences')
export class ViewPreferencesController {
  constructor(private readonly service: ViewPreferencesService) {}

  /**
   * GET /api/view-preferences/kanban-pins — the caller's Kanban stage pins (KAN-05.2),
   * a per-pipeline map. Declared before `:viewKey` so the static segment is never
   * captured as a view key.
   */
  @SelfService()
  @Get('kanban-pins')
  // Kanban's own preference: the sales roles, as the default rule already admits; MIS has no
  // Kanban (R1-D3).
  @Roles(...SALES_MODULE_ROLES)
  getKanbanPins(): Promise<KanbanPins> {
    return this.service.getKanbanPins();
  }

  /**
   * PUT /api/view-preferences/kanban-pins — pin (or unpin) one stage of a pipeline for
   * the caller; returns the updated map. One pin per pipeline.
   */
  @SelfService()
  @Put('kanban-pins')
  @Roles(...SALES_MODULE_ROLES)
  setKanbanPin(@Body() dto: SetKanbanPinDto): Promise<KanbanPins> {
    return this.service.setKanbanPin(dto.pipeline, dto.stage ?? null);
  }

  /**
   * GET /api/view-preferences/lead-aging-thresholds — the caller's Lead Aging bands
   * (RPT-02.8), falling back to the report's defaults. Declared before `:viewKey` so the
   * static segment is never captured as a view key.
   */
  @SelfService()
  @Get('lead-aging-thresholds')
  getAgingThresholds(): Promise<AgingThresholds> {
    return this.service.getAgingThresholds();
  }

  /** PUT /api/view-preferences/lead-aging-thresholds — saves the caller's bands. */
  @SelfService()
  @Put('lead-aging-thresholds')
  setAgingThresholds(
    @Body() dto: SetAgingThresholdsDto,
  ): Promise<AgingThresholds> {
    return this.service.saveAgingThresholds({
      green: dto.green,
      amber: dto.amber,
    });
  }

  /**
   * GET /api/view-preferences/lead-first-response-settings — the caller's First Response
   * settings (RPT-02.9). Declared before `:viewKey` so the static segment is never
   * captured as a view key.
   */
  @SelfService()
  @Get('lead-first-response-settings')
  getFirstResponseSettings(): Promise<FirstResponseSettings> {
    return this.service.getFirstResponseSettings();
  }

  /** PUT /api/view-preferences/lead-first-response-settings — saves them. */
  @SelfService()
  @Put('lead-first-response-settings')
  setFirstResponseSettings(
    @Body() dto: SetFirstResponseSettingsDto,
  ): Promise<FirstResponseSettings> {
    return this.service.saveFirstResponseSettings({
      lateHours: dto.lateHours,
    });
  }

  /** GET /api/view-preferences/:viewKey — the caller's saved layout, or null. */
  @SelfService()
  @Get(':viewKey')
  get(
    @Param('viewKey') viewKey: string,
  ): Promise<{ layout: ColumnLayout | null }> {
    return this.service.get(viewKey);
  }

  /** PUT /api/view-preferences/:viewKey — save the caller's layout for a view. */
  @SelfService()
  @Put(':viewKey')
  save(
    @Param('viewKey') viewKey: string,
    @Body() dto: SaveViewPreferenceDto,
  ): Promise<{ layout: ColumnLayout }> {
    return this.service.save(viewKey, dto);
  }
}

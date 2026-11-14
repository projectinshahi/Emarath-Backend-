import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { UserRole } from '../generated/prisma/client';
import { Roles } from '../auth/roles.decorator';
import { SALES_MODULE_ROLES } from '../auth/role-groups';
import { CurrentUserService } from '../auth/current-user';
import { SettingsService } from './settings.service';
import {
  SalesCrmDuplicateSettings,
  UpdateSalesCrmDuplicateDto,
} from './dto/sales-crm-duplicate.dto';
import {
  OrganizationGeneralSettings,
  UpdateOrganizationGeneralDto,
} from './dto/organization-general.dto';
import {
  OrganizationCompanyDetails,
  UpdateOrganizationCompanyDto,
} from './dto/organization-company.dto';
import {
  CreateHostDomainDto,
  OrganizationHostMapping,
} from './dto/organization-host-mapping.dto';
import {
  CommunicationAlertsSettings,
  UpdateCommunicationAlertsDto,
} from './dto/communication-alerts.dto';
import {
  AssignmentGeneralSettings,
  UpdateAssignmentGeneralDto,
} from './dto/assignment-general.dto';
import {
  CallStatusRow,
  CallTrackingGeneralSettings,
  UpdateCallStatusDto,
  UpdateCallTrackingGeneralDto,
} from './dto/call-tracking.dto';
import {
  SalesCrmGeneralSettings,
  UpdateSalesCrmGeneralDto,
} from './dto/sales-crm-general.dto';
import {
  ActivityGeneralSettings,
  ActivityWorkflowSettings,
  FollowUpType,
  SaveFollowUpTypeDto,
  UpdateActivityGeneralDto,
} from './dto/activity-reminders.dto';
import {
  ApplicationGeneralSettings,
  DashboardFieldCatalogue,
  DashboardSettings,
  UpdateApplicationGeneralDto,
  UpdateDashboardSettingsDto,
} from './dto/application-controls.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';

/**
 * App-global Settings, under `/api/settings`.
 *
 * `SUPERADMIN` for the whole controller, reads included — matching `UsersController` and
 * `RolesController`. These settings are company policy: they decide what every user sees
 * (lead ordering, field labels) and what is hidden from them (mobile masking), so reading
 * them is as much an administrative act as changing them.
 *
 * Thin by design: the DTO validates, the service persists.
 */
@Controller('settings')
@Roles(UserRole.SUPERADMIN)
export class SettingsController {
  constructor(
    private readonly service: SettingsService,
    private readonly currentUser: CurrentUserService,
  ) {}

  /** GET /api/settings/organization/general — the saved payload, or the defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('organization/general')
  getOrganizationGeneral(): Promise<OrganizationGeneralSettings> {
    return this.service.getOrganizationGeneral();
  }

  /** PUT /api/settings/organization/general — replaces the payload; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('organization/general')
  saveOrganizationGeneral(
    @Body() dto: UpdateOrganizationGeneralDto,
  ): Promise<OrganizationGeneralSettings> {
    return this.service.saveOrganizationGeneral(dto);
  }

  /** GET /api/settings/organization/company-details — the saved payload, or a blank record. */
  @RequirePermission('system-settings', 'view')
  @Get('organization/company-details')
  getOrganizationCompany(): Promise<OrganizationCompanyDetails> {
    return this.service.getOrganizationCompany();
  }

  /** PUT /api/settings/organization/company-details — replaces the payload; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('organization/company-details')
  saveOrganizationCompany(
    @Body() dto: UpdateOrganizationCompanyDto,
  ): Promise<OrganizationCompanyDetails> {
    return this.service.saveOrganizationCompany(dto);
  }

  /** GET /api/settings/organization/host-mapping — the mapped domains, newest last. */
  @RequirePermission('system-settings', 'view')
  @Get('organization/host-mapping')
  getOrganizationHostMapping(): Promise<OrganizationHostMapping> {
    return this.service.getOrganizationHostMapping();
  }

  /**
   * POST /api/settings/organization/host-mapping/domains — adds one domain and returns
   * the whole list, so one Save is one request and the screen redraws from the response.
   */
  @RequirePermission('system-settings', 'create')
  @Post('organization/host-mapping/domains')
  addHostDomain(
    @Body() dto: CreateHostDomainDto,
  ): Promise<OrganizationHostMapping> {
    return this.service.addHostDomain(dto);
  }

  /** DELETE /api/settings/organization/host-mapping/domains/:id — returns what is left. */
  @RequirePermission('system-settings', 'delete')
  @Delete('organization/host-mapping/domains/:id')
  deleteHostDomain(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<OrganizationHostMapping> {
    return this.service.deleteHostDomain(id);
  }

  /** GET /api/settings/communication/alerts — the saved switch, or its default. */
  @RequirePermission('system-settings', 'view')
  @Get('communication/alerts')
  getCommunicationAlerts(): Promise<CommunicationAlertsSettings> {
    return this.service.getCommunicationAlerts();
  }

  /** PUT /api/settings/communication/alerts — replaces it; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('communication/alerts')
  saveCommunicationAlerts(
    @Body() dto: UpdateCommunicationAlertsDto,
  ): Promise<CommunicationAlertsSettings> {
    return this.service.saveCommunicationAlerts(dto);
  }

  /** GET /api/settings/assignment/general — the saved payload, or the defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('assignment/general')
  getAssignmentGeneral(): Promise<AssignmentGeneralSettings> {
    return this.service.getAssignmentGeneral();
  }

  /** PUT /api/settings/assignment/general — replaces it; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('assignment/general')
  saveAssignmentGeneral(
    @Body() dto: UpdateAssignmentGeneralDto,
  ): Promise<AssignmentGeneralSettings> {
    return this.service.saveAssignmentGeneral(dto);
  }

  /** GET /api/settings/call-tracking/general — the saved payload, or the defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('call-tracking/general')
  getCallTrackingGeneral(): Promise<CallTrackingGeneralSettings> {
    return this.service.getCallTrackingGeneral();
  }

  /** PUT /api/settings/call-tracking/general — replaces it; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('call-tracking/general')
  saveCallTrackingGeneral(
    @Body() dto: UpdateCallTrackingGeneralDto,
  ): Promise<CallTrackingGeneralSettings> {
    return this.service.saveCallTrackingGeneral(dto);
  }

  /** GET /api/settings/call-tracking/call-statuses — all six, in the reference's order. */
  @RequirePermission('system-settings', 'view')
  @Get('call-tracking/call-statuses')
  getCallStatuses(): Promise<CallStatusRow[]> {
    return this.service.getCallStatuses();
  }

  /**
   * PATCH /api/settings/call-tracking/call-statuses/:providerStatus — renames one
   * label. The provider status is a path segment precisely because it is not editable.
   */
  @RequirePermission('system-settings', 'edit')
  @Patch('call-tracking/call-statuses/:providerStatus')
  saveCallStatus(
    @Param('providerStatus') providerStatus: string,
    @Body() dto: UpdateCallStatusDto,
  ): Promise<CallStatusRow[]> {
    return this.service.saveCallStatus(providerStatus, dto);
  }

  /** GET /api/settings/activity-reminders/general — the saved payload, or the defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('activity-reminders/general')
  getActivityGeneral(): Promise<ActivityGeneralSettings> {
    return this.service.getActivityGeneral();
  }

  /** PUT /api/settings/activity-reminders/general — replaces the payload. */
  @RequirePermission('system-settings', 'edit')
  @Put('activity-reminders/general')
  saveActivityGeneral(
    @Body() dto: UpdateActivityGeneralDto,
  ): Promise<ActivityGeneralSettings> {
    return this.service.saveActivityGeneral(dto);
  }

  /** GET /api/settings/activity-reminders/follow-up-types — the configured types. */
  @RequirePermission('system-settings', 'view')
  @Get('activity-reminders/follow-up-types')
  getFollowUpTypes(): Promise<FollowUpType[]> {
    return this.service.getFollowUpTypes();
  }

  /** POST /api/settings/activity-reminders/follow-up-types — adds one; returns the list. */
  @RequirePermission('system-settings', 'create')
  @Post('activity-reminders/follow-up-types')
  async createFollowUpType(
    @Body() dto: SaveFollowUpTypeDto,
  ): Promise<FollowUpType[]> {
    const actor = await this.currentUser.resolve();
    return this.service.createFollowUpType(dto, actor.id);
  }

  /** PATCH /api/settings/activity-reminders/follow-up-types/:id — edits one. */
  @RequirePermission('system-settings', 'edit')
  @Patch('activity-reminders/follow-up-types/:id')
  updateFollowUpType(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveFollowUpTypeDto,
  ): Promise<FollowUpType[]> {
    return this.service.updateFollowUpType(id, dto);
  }

  /** DELETE /api/settings/activity-reminders/follow-up-types/:id — removes one. */
  @RequirePermission('system-settings', 'delete')
  @Delete('activity-reminders/follow-up-types/:id')
  deleteFollowUpType(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<FollowUpType[]> {
    return this.service.deleteFollowUpType(id);
  }

  /**
   * GET /api/settings/activity-reminders/workflow — the follow-up form's own configuration.
   *
   * The one read on this controller that is not `SUPERADMIN`: an agent's Add Follow-up
   * drawer has to honour the configured types, their field order and the workflow
   * switches, and it cannot honour what it is forbidden to read. Every mutation above
   * stays administrator-only, so this widens a read, never a write (ADR-0071).
   */
  @RequirePermission('leads', 'view')
  @Get('activity-reminders/workflow')
  // MIS reads the follow-up types the Activities and Leads lists render with (R1, enforce mode).
  @Roles(...SALES_MODULE_ROLES, UserRole.MIS)
  getActivityWorkflow(): Promise<ActivityWorkflowSettings> {
    return this.service.getActivityWorkflow();
  }

  /** GET /api/settings/sales-crm/duplicate — the saved payload, or the shipped defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('sales-crm/duplicate')
  getSalesCrmDuplicate(): Promise<SalesCrmDuplicateSettings> {
    return this.service.getSalesCrmDuplicate();
  }

  /**
   * PUT /api/settings/sales-crm/duplicate — replaces the payload; returns what was
   * stored. The author of a change is resolved from the authenticated session, never
   * taken from the body.
   */
  @RequirePermission('system-settings', 'edit')
  @Put('sales-crm/duplicate')
  async saveSalesCrmDuplicate(
    @Body() dto: UpdateSalesCrmDuplicateDto,
  ): Promise<SalesCrmDuplicateSettings> {
    const actor = await this.currentUser.resolve();
    return this.service.saveSalesCrmDuplicate(dto, actor.id);
  }

  /** GET /api/settings/sales-crm/general — the saved payload, or the shipped defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('sales-crm/general')
  getSalesCrmGeneral(): Promise<SalesCrmGeneralSettings> {
    return this.service.getSalesCrmGeneral();
  }

  /** PUT /api/settings/sales-crm/general — replaces the payload; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('sales-crm/general')
  saveSalesCrmGeneral(
    @Body() dto: UpdateSalesCrmGeneralDto,
  ): Promise<SalesCrmGeneralSettings> {
    return this.service.saveSalesCrmGeneral(dto);
  }

  /** GET /api/settings/application-controls/general — the saved switches, or their defaults. */
  @RequirePermission('system-settings', 'view')
  @Get('application-controls/general')
  getApplicationGeneral(): Promise<ApplicationGeneralSettings> {
    return this.service.getApplicationGeneral();
  }

  /** PUT /api/settings/application-controls/general — replaces them; returns what was stored. */
  @RequirePermission('system-settings', 'edit')
  @Put('application-controls/general')
  saveApplicationGeneral(
    @Body() dto: UpdateApplicationGeneralDto,
  ): Promise<ApplicationGeneralSettings> {
    return this.service.saveApplicationGeneral(dto);
  }

  /** GET /api/settings/application-controls/dashboard — both modes' configuration. */
  @RequirePermission('system-settings', 'view')
  @Get('application-controls/dashboard')
  getDashboardSettings(): Promise<DashboardSettings> {
    return this.service.getDashboardSettings();
  }

  /**
   * GET /api/settings/application-controls/dashboard/fields — the options each mode
   * offers, from the live Stage and Lead Source catalogues.
   */
  @RequirePermission('system-settings', 'view')
  @Get('application-controls/dashboard/fields')
  getDashboardFields(): Promise<DashboardFieldCatalogue> {
    return this.service.getDashboardFields();
  }

  /**
   * PUT /api/settings/application-controls/dashboard — replaces the configuration.
   *
   * Both modes travel in one payload: that is what makes switching mode non-destructive
   * a property of the write rather than a hope about the screen.
   */
  @RequirePermission('system-settings', 'edit')
  @Put('application-controls/dashboard')
  saveDashboardSettings(
    @Body() dto: UpdateDashboardSettingsDto,
  ): Promise<DashboardSettings> {
    return this.service.saveDashboardSettings(dto);
  }
}

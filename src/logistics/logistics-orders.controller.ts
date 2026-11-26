import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuditedExport } from '../audit/audited-export';
import { Roles } from '../auth/roles.decorator';
import { LogisticsOrdersService } from './logistics-orders.service';
import {
  ACTION_ROLES,
  EXPORT_ROLES,
  LOGISTICS_READ_ROLES,
} from './logistics-roles';
import {
  AddAwbDto,
  CorrectAwbDto,
  CorrectDeliveryDateDto,
  DispatchOrderDto,
  ListLogisticsOrdersDto,
  LogisticsDeliveryScheduleResponse,
  LogisticsOrderFilterOptions,
  LogisticsOrderFiltersDto,
  LogisticsOrderListResponse,
  LogisticsOrderResponse,
  LogisticsOrderSummaryResponse,
  OrderReasonDto,
  QcDecisionDto,
  QcRejectDto,
  RecordDeliveryAttemptDto,
  SetDeliveryDateDto,
  UpdateLogisticsOrderDto,
} from './dto/logistics-order.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';

/**
 * The Logistics order API (ADR-0085), with the permissions of the client clarification of
 * 2026-10-01 (`logistics-roles.ts`). They are enforced here rather than in the UI: QC verifies
 * and rejects; both Logistics roles dispatch, enter the AWB after dispatch, record failed delivery
 * attempts, deliver and cancel, and export the QC-verified orders for the delivery partner; the
 * Logistics Manager also
 * records RTO, edits a QC-verified order and corrects an AWB after dispatch; the Sales Manager
 * resubmits a rejected order; the sales agent and the Sales Manager set the delivery date until
 * QC verifies the order (Phase 2D); Customer Service and Marketing only read. `@Roles()` is what
 * admits an operational role to a route in the first place (ADR-0084), so a route that forgets
 * it is closed, not open.
 *
 * Every order returned also carries `allowedActions`, computed from the same `ACTION_ROLES`
 * these routes read — advisory for the UI only. These routes, the caller's scope and the
 * transition table remain the authority; a caller that ignores the list is refused exactly as
 * before.
 */
@Controller('logistics/orders')
export class LogisticsOrdersController {
  constructor(private readonly orders: LogisticsOrdersService) {}

  @RequirePermission('orders', 'view')
  @Get()
  @Roles(...LOGISTICS_READ_ROLES)
  list(
    @Query() query: ListLogisticsOrdersDto,
  ): Promise<LogisticsOrderListResponse> {
    return this.orders.list(query);
  }

  /**
   * The queue's counts per status, country and city. Declared before `:id`, which would
   * otherwise take it.
   */
  @RequirePermission('orders', 'view')
  @Get('summary')
  @Roles(...LOGISTICS_READ_ROLES)
  summary(
    @Query() query: LogisticsOrderFiltersDto,
  ): Promise<LogisticsOrderSummaryResponse> {
    return this.orders.summary(query);
  }

  /**
   * The delivery schedule: counts per delivery bucket and per day for the coming two weeks, under
   * every filter but the delivery date's own. Before `:id`.
   */
  @RequirePermission('orders', 'view')
  @Get('delivery-schedule')
  @Roles(...LOGISTICS_READ_ROLES)
  deliverySchedule(
    @Query() query: LogisticsOrderFiltersDto,
  ): Promise<LogisticsDeliveryScheduleResponse> {
    return this.orders.deliverySchedule(query);
  }

  /** The country and city values the filter offers — the caller's scope only. Before `:id`. */
  @RequirePermission('orders', 'view')
  @Get('filter-options')
  @Roles(...LOGISTICS_READ_ROLES)
  filterOptions(): Promise<LogisticsOrderFilterOptions> {
    return this.orders.filterOptions();
  }

  /**
   * The QC-verified orders under the queue's filters, as a CSV for the delivery partner (3PL-01):
   * the roles that dispatch only (`EXPORT_ROLES`). The service forces QC Verified; the export is
   * recorded once the file has streamed. Before `:id`.
   */
  @RequirePermission('data-import-export', 'export')
  @Get('export')
  @Roles(...EXPORT_ROLES)
  @AuditedExport('logistics.orders.export')
  export(
    @Query() query: LogisticsOrderFiltersDto,
    @Res() res: Response,
  ): Promise<number> {
    return this.orders.exportCsv(query, res);
  }

  @RequirePermission('orders', 'view')
  @Get(':id')
  @Roles(...LOGISTICS_READ_ROLES)
  get(@Param('id', ParseUUIDPipe) id: string): Promise<LogisticsOrderResponse> {
    return this.orders.get(id);
  }

  @RequirePermission('qc', 'approve')
  @Post(':id/qc-verify')
  @Roles(...ACTION_ROLES.QC_VERIFY)
  qcVerify(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QcDecisionDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.qcVerify(id, dto);
  }

  @RequirePermission('qc', 'approve')
  @Post(':id/qc-reject')
  @Roles(...ACTION_ROLES.QC_REJECT)
  qcReject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QcRejectDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.qcReject(id, dto);
  }

  @RequirePermission('orders', 'edit')
  @Post(':id/resubmit')
  @Roles(...ACTION_ROLES.RESUBMIT)
  resubmit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QcDecisionDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.resubmit(id, dto);
  }

  @RequirePermission('dispatch', 'create')
  @Post(':id/dispatch')
  @Roles(...ACTION_ROLES.DISPATCH)
  dispatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DispatchOrderDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.dispatch(id, dto);
  }

  /** A failed delivery attempt on a dispatched order (client, 2026-11-20: cancelled after three). */
  @RequirePermission('dispatch', 'edit')
  @Post(':id/delivery-attempts')
  @Roles(...ACTION_ROLES.RECORD_ATTEMPT)
  recordDeliveryAttempt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordDeliveryAttemptDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.recordDeliveryAttempt(id, dto);
  }

  @RequirePermission('dispatch', 'edit')
  @Post(':id/deliver')
  @Roles(...ACTION_ROLES.DELIVER)
  deliver(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.deliver(id);
  }

  @RequirePermission('dispatch', 'edit')
  @Post(':id/cancel')
  @Roles(...ACTION_ROLES.CANCEL)
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OrderReasonDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.cancel(id, dto);
  }

  @RequirePermission('dispatch', 'edit')
  @Post(':id/rto')
  @Roles(...ACTION_ROLES.RTO)
  rto(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OrderReasonDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.rto(id, dto);
  }

  /** The Logistics Manager's correction of a QC-verified order's data (Q5). */
  @RequirePermission('orders', 'edit')
  @Patch(':id')
  @Roles(...ACTION_ROLES.EDIT)
  edit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLogisticsOrderDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.edit(id, dto);
  }

  /** The AWB of a dispatched order that has none yet, entered after dispatch (client, 2026-11-20). */
  @RequirePermission('dispatch', 'edit')
  @Post(':id/awb')
  @Roles(...ACTION_ROLES.ADD_AWB)
  addAwb(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddAwbDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.addAwb(id, dto);
  }

  /** The Logistics Manager's correction of the AWB after dispatch (Q9). */
  @RequirePermission('dispatch', 'edit')
  @Patch(':id/awb')
  @Roles(...ACTION_ROLES.CORRECT_AWB)
  correctAwb(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CorrectAwbDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.correctAwb(id, dto);
  }

  /** Sales sets or changes the requested delivery date before QC verifies the order (Phase 2D). */
  @RequirePermission('orders', 'edit')
  @Patch(':id/delivery-date')
  @Roles(...ACTION_ROLES.SET_DELIVERY_DATE)
  setDeliveryDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetDeliveryDateDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.setDeliveryDate(id, dto);
  }

  /** The Logistics team corrects the delivery date once QC has verified the order, with a reason. */
  @RequirePermission('dispatch', 'edit')
  @Patch(':id/delivery-date-correction')
  @Roles(...ACTION_ROLES.CORRECT_DELIVERY_DATE)
  correctDeliveryDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CorrectDeliveryDateDto,
  ): Promise<LogisticsOrderResponse> {
    return this.orders.correctDeliveryDate(id, dto);
  }
}

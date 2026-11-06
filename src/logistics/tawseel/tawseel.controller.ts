import { Controller, Get } from '@nestjs/common';
import { Roles } from '../../auth/roles.decorator';
import { MANAGER_ROLES } from '../logistics-roles';
import {
  TawseelClient,
  TawseelPickupLocationListResponse,
} from './tawseel.client';
import { RequirePermission } from '../../permissions/require-permission.decorator';

/**
 * The Tawseel courier API, Phase 1: read-only, under `/api/logistics/tawseel`.
 *
 * The pickup locations are the Tawseel account's own configuration, so the Logistics Manager and
 * the admin read them (`MANAGER_ROLES`). Every other role is refused by the role gate before
 * Tawseel is called. The credentials stay on the server: a response carries only what Tawseel
 * listed.
 */
@Controller('logistics/tawseel')
export class TawseelController {
  constructor(private readonly tawseel: TawseelClient) {}

  /**
   * GET /api/logistics/tawseel/pickup-locations — the account's pickup locations, as Tawseel lists
   * them. Unpaginated: Tawseel returns the whole list, a handful of warehouses.
   */
  @RequirePermission('dispatch', 'view')
  @Get('pickup-locations')
  @Roles(...MANAGER_ROLES)
  async pickupLocations(): Promise<TawseelPickupLocationListResponse> {
    const rows = await this.tawseel.getPickupLocations();
    return { rows, total: rows.length };
  }
}

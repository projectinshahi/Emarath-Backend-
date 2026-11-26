import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { UserRole } from '../generated/prisma/client';
import { Roles } from '../auth/roles.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { WhatsappService } from './whatsapp.service';
import {
  SendLeadWhatsappDto,
  type WhatsappChannelResponse,
  type WhatsappMessageItem,
  type WhatsappTemplatesResponse,
} from './dto/whatsapp.dto';

/**
 * Who sends WhatsApp through DoubleTick: the Sales Agent/Telecaller alone (client answer 3.4).
 * Enforced here, on the server; every other role keeps the composer's wa.me hand-off. Widening
 * it later is this one list (D4), after the client approves.
 */
export const WHATSAPP_SEND_ROLES: readonly UserRole[] = [UserRole.SALES_AGENT];

/** DoubleTick WhatsApp (S1/S2). The API key and provider URLs never leave the server. */
@Controller()
export class WhatsappController {
  constructor(private readonly whatsapp: WhatsappService) {}

  /** GET /api/whatsapp/channel — the configured number as DoubleTick reports it (admin). */
  @RequirePermission('system-settings', 'view')
  @Get('whatsapp/channel')
  @Roles(UserRole.SUPERADMIN)
  channel(): Promise<WhatsappChannelResponse> {
    return this.whatsapp.channel();
  }

  /** GET /api/whatsapp/templates — approved templates of that number, for the composer. */
  @RequirePermission('leads', 'view')
  @Get('whatsapp/templates')
  @Roles(...WHATSAPP_SEND_ROLES)
  templates(): Promise<WhatsappTemplatesResponse> {
    return this.whatsapp.templates();
  }

  /** GET /api/leads/:id/whatsapp-messages — the lead's Whatsapp Log (anyone who sees the lead). */
  @RequirePermission('leads', 'view')
  @Get('leads/:id/whatsapp-messages')
  messages(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WhatsappMessageItem[]> {
    return this.whatsapp.messages(id);
  }

  /** POST /api/leads/:id/whatsapp — send one approved template to this lead. */
  @RequirePermission('leads', 'edit')
  @Post('leads/:id/whatsapp')
  @Roles(...WHATSAPP_SEND_ROLES)
  @HttpCode(200)
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendLeadWhatsappDto,
  ): Promise<WhatsappMessageItem> {
    return this.whatsapp.send(id, dto);
  }
}

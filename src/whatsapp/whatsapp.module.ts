import { Module } from '@nestjs/common';
import { DoubleTickClient } from './doubletick.client';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';

/** WhatsApp through DoubleTick (DoubleTick integration S1/S2). */
@Module({
  controllers: [WhatsappController],
  providers: [DoubleTickClient, WhatsappService],
})
export class WhatsappModule {}

import {
  IsNotEmpty,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/** POST /api/leads/:id/whatsapp — send one approved DoubleTick template to the lead. */
export class SendLeadWhatsappDto {
  /**
   * A UUID v4 the composer generates once per message and repeats on a retry: it becomes
   * DoubleTick's `messageId`, so a repeated request never sends a second message.
   */
  @IsUUID('4', { message: 'messageId must be a UUID v4' })
  messageId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  templateName!: string;

  @IsString()
  @Matches(/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/, {
    message: 'language must be a template language code such as en',
  })
  language!: string;

  /** The recipient; must be one of the lead's own numbers. */
  @IsString()
  @Matches(/^\+?[\d\s-]{6,32}$/, { message: 'to must be a phone number' })
  to!: string;
}

/** One approved template the composer may offer. */
export interface WhatsappTemplateItem {
  name: string;
  language: string;
  category: string;
  /** TEXT, IMAGE, VIDEO or DOCUMENT; null when the template has no header. */
  headerFormat: string | null;
  /** The body text, shown as the composer's preview. */
  body: string;
  /** False when the template needs values Emarath cannot fill yet (body variables). */
  sendable: boolean;
}

export interface WhatsappTemplatesResponse {
  /** False while DoubleTick is not set up: the composer keeps its wa.me hand-off. */
  enabled: boolean;
  templates: WhatsappTemplateItem[];
}

export interface WhatsappChannelResponse {
  enabled: boolean;
  wabaNumber: string | null;
  channel: {
    channelId: string;
    wabaNumber: string | null;
    displayName: string | null;
    status: string;
  } | null;
}

/** One row of the lead's Whatsapp Log. */
export interface WhatsappMessageItem {
  id: string;
  providerMessageId: string;
  sentAt: string;
  templateName: string;
  content: string | null;
  sentBy: string | null;
  source: 'DoubleTick';
  status: string;
  failureReason: string | null;
}

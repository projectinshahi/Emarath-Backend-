-- DoubleTick S2: messages Emarath sends through DoubleTick. Additive only.
CREATE TABLE "whatsapp_messages" (
    "id" UUID NOT NULL,
    "lead_id" UUID NOT NULL,
    "provider_message_id" VARCHAR(64) NOT NULL,
    "dt_message_id" VARCHAR(64),
    "from_number" VARCHAR(32) NOT NULL,
    "to_number" VARCHAR(32) NOT NULL,
    "template_name" VARCHAR(512) NOT NULL,
    "template_language" VARCHAR(16) NOT NULL,
    "content" TEXT,
    "status" VARCHAR(16) NOT NULL,
    "status_at" TIMESTAMP(3),
    "failure_reason" VARCHAR(500),
    "sent_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "whatsapp_messages_provider_message_id_key" ON "whatsapp_messages"("provider_message_id");
CREATE INDEX "whatsapp_messages_lead_id_created_at_idx" ON "whatsapp_messages"("lead_id", "created_at" DESC);

ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_sent_by_id_fkey" FOREIGN KEY ("sent_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

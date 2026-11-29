-- WhatsApp parity additions (ADR 0028): profile photo, last seen, group description, "Delete for me".
-- The AVATAR file purpose is application code only (no database enum).
ALTER TABLE "users" ADD COLUMN "avatarKey" TEXT;
ALTER TABLE "users" ADD COLUMN "lastSeenAt" TIMESTAMPTZ(3);
ALTER TABLE "users" ADD COLUMN "showLastSeen" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "conversations" ADD COLUMN "description" TEXT;

CREATE TABLE "message_hidden" (
    "messageId" BIGINT NOT NULL,
    "userId" UUID NOT NULL,
    "hiddenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_hidden_pkey" PRIMARY KEY ("messageId","userId")
);

CREATE INDEX "message_hidden_userId_idx" ON "message_hidden"("userId");

ALTER TABLE "message_hidden" ADD CONSTRAINT "message_hidden_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_hidden" ADD CONSTRAINT "message_hidden_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

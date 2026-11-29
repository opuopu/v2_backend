-- Private starred messages (ADR 0023).
CREATE TABLE "message_stars" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "messageId" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_stars_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "message_stars_userId_messageId_key" ON "message_stars"("userId", "messageId");

ALTER TABLE "message_stars" ADD CONSTRAINT "message_stars_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_stars" ADD CONSTRAINT "message_stars_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

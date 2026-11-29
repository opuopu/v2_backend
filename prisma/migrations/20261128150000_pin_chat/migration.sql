-- A person can pin a few chats to the top of their own list (ADR 0022).
ALTER TABLE "conversation_members" ADD COLUMN "pinnedAt" TIMESTAMPTZ(3);

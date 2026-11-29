-- T-139 / ADR 0026: the chat card of an update in the order's project group.
ALTER TABLE "update_sheet_entries" ADD COLUMN "cardMessageId" BIGINT;

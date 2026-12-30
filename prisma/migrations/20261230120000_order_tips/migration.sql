-- ADR 0143: tip rows of the KAM sheet, counted in their main order's value. Additive only.
CREATE TABLE "order_tips" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "tipKey" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "sourceId" UUID,
    "sheetRow" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "order_tips_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "order_tips_tipKey_key" ON "order_tips"("tipKey");
CREATE INDEX "order_tips_orderId_idx" ON "order_tips"("orderId");
CREATE INDEX "order_tips_sourceId_idx" ON "order_tips"("sourceId");

ALTER TABLE "order_tips" ADD CONSTRAINT "order_tips_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

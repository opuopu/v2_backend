-- CreateTable
CREATE TABLE "order_assignees" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "assignedById" UUID,
    "assignedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_assignees_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_assignees_userId_idx" ON "order_assignees"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "order_assignees_orderId_userId_key" ON "order_assignees"("orderId", "userId");

-- AddForeignKey
ALTER TABLE "order_assignees" ADD CONSTRAINT "order_assignees_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_assignees" ADD CONSTRAINT "order_assignees_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_assignees" ADD CONSTRAINT "order_assignees_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ADR 0155: copy each order's single assignee into the new table. Nothing is dropped or changed.
INSERT INTO "order_assignees" ("id", "orderId", "userId", "assignedById", "assignedAt")
SELECT gen_random_uuid(), o."id", o."assigneeId", NULL, COALESCE(o."assignedAt", o."updatedAt")
FROM "orders" o
WHERE o."assigneeId" IS NOT NULL
ON CONFLICT ("orderId", "userId") DO NOTHING;

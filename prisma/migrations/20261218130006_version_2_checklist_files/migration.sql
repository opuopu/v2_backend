-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "WorkEventType" ADD VALUE 'CHECKLIST_CONFIRMED';
ALTER TYPE "WorkEventType" ADD VALUE 'TASK_DONE';
ALTER TYPE "WorkEventType" ADD VALUE 'TASK_UNDONE';
ALTER TYPE "WorkEventType" ADD VALUE 'ORDER_FILE_ADDED';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "checklistConfirmedAt" TIMESTAMPTZ(3),
ADD COLUMN     "checklistConfirmedById" UUID,
ADD COLUMN     "projectTypeId" UUID;

-- CreateTable
CREATE TABLE "project_types" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "matchWords" TEXT[],
    "tasks" JSONB NOT NULL,
    "requiredFiles" TEXT[],
    "isCommon" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "project_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_tasks" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "part" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "dueDate" DATE,
    "position" INTEGER NOT NULL,
    "doneAt" TIMESTAMPTZ(3),
    "doneById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "order_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_files" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "url" TEXT,
    "key" TEXT,
    "name" TEXT,
    "contentType" TEXT,
    "size" INTEGER,
    "addedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "project_types_name_key" ON "project_types"("name");

-- CreateIndex
CREATE INDEX "order_tasks_orderId_position_idx" ON "order_tasks"("orderId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "order_files_key_key" ON "order_files"("key");

-- CreateIndex
CREATE UNIQUE INDEX "order_files_orderId_label_key" ON "order_files"("orderId", "label");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_projectTypeId_fkey" FOREIGN KEY ("projectTypeId") REFERENCES "project_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_tasks" ADD CONSTRAINT "order_tasks_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_files" ADD CONSTRAINT "order_files_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateEnum
CREATE TYPE "WorkQcState" AS ENUM ('PENDING', 'PASSED', 'FAILED');

-- AlterTable
ALTER TABLE "work_items" ADD COLUMN     "qcAt" TIMESTAMPTZ(3),
ADD COLUMN     "qcById" UUID,
ADD COLUMN     "qcNote" TEXT,
ADD COLUMN     "qcState" "WorkQcState";

-- CreateIndex
CREATE INDEX "work_items_orderId_qcState_idx" ON "work_items"("orderId", "qcState");

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_qcById_fkey" FOREIGN KEY ("qcById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

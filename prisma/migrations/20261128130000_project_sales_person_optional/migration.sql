-- The sheet's E. ID need not be a portal user (ADR 0019).
ALTER TABLE "projects" ALTER COLUMN "salesPersonId" DROP NOT NULL;
ALTER TABLE "projects" ADD COLUMN "salesEmployeeId" TEXT;

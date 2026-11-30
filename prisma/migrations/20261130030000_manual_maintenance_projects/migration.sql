-- ADR 0040: manual maintenance projects
CREATE TYPE "ProjectOrigin" AS ENUM ('KAM', 'PORTAL');
ALTER TYPE "WorkEventType" ADD VALUE 'PROJECT_CREATED';
ALTER TABLE "projects" ALTER COLUMN "sourceId" DROP NOT NULL;
ALTER TABLE "projects" ADD COLUMN "origin" "ProjectOrigin" NOT NULL DEFAULT 'KAM';
ALTER TABLE "projects" ADD COLUMN "createdById" UUID;
ALTER TABLE "projects" ADD CONSTRAINT "projects_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

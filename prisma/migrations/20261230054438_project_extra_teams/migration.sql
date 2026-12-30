-- CreateTable
CREATE TABLE "project_extra_teams" (
    "projectId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "addedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_extra_teams_pkey" PRIMARY KEY ("projectId","teamId")
);

-- CreateIndex
CREATE INDEX "project_extra_teams_teamId_idx" ON "project_extra_teams"("teamId");

-- AddForeignKey
ALTER TABLE "project_extra_teams" ADD CONSTRAINT "project_extra_teams_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_extra_teams" ADD CONSTRAINT "project_extra_teams_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

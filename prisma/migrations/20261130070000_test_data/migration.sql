-- ADR 0049: test data flag and the links the remove script restores.
ALTER TABLE "users" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "org_units" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "profiles" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "test_profile_links" (
    "profileId" UUID NOT NULL,
    "originalSalesTeamId" UUID,
    "createdByTest" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_profile_links_pkey" PRIMARY KEY ("profileId")
);

CREATE TABLE "test_project_links" (
    "projectId" UUID NOT NULL,
    "originalTeamId" UUID,
    "originalServiceLineId" UUID,
    "originalDeliveredBy" TEXT,
    "originalProfileId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_project_links_pkey" PRIMARY KEY ("projectId")
);

ALTER TABLE "test_profile_links" ADD CONSTRAINT "test_profile_links_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "test_project_links" ADD CONSTRAINT "test_project_links_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ADR 0144: several Ops Managers, Operation teams and Sales teams per Direct Clients client.
-- Additive only: three new dc_ tables. Nothing existing is altered; dc_clients keeps its single columns.

-- CreateTable
CREATE TABLE "dc_client_ops_managers" (
    "clientId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_client_ops_managers_pkey" PRIMARY KEY ("clientId","userId")
);

-- CreateTable
CREATE TABLE "dc_client_teams" (
    "clientId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_client_teams_pkey" PRIMARY KEY ("clientId","teamId")
);

-- CreateTable
CREATE TABLE "dc_client_sales_teams" (
    "clientId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_client_sales_teams_pkey" PRIMARY KEY ("clientId","teamId")
);

-- CreateIndex
CREATE INDEX "dc_client_ops_managers_userId_idx" ON "dc_client_ops_managers"("userId");

-- CreateIndex
CREATE INDEX "dc_client_teams_teamId_idx" ON "dc_client_teams"("teamId");

-- CreateIndex
CREATE INDEX "dc_client_sales_teams_teamId_idx" ON "dc_client_sales_teams"("teamId");

-- AddForeignKey
ALTER TABLE "dc_client_ops_managers" ADD CONSTRAINT "dc_client_ops_managers_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_client_ops_managers" ADD CONSTRAINT "dc_client_ops_managers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_client_teams" ADD CONSTRAINT "dc_client_teams_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_client_teams" ADD CONSTRAINT "dc_client_teams_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_client_sales_teams" ADD CONSTRAINT "dc_client_sales_teams_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_client_sales_teams" ADD CONSTRAINT "dc_client_sales_teams_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Copy each client's current single values into the new tables (reads dc_clients, writes only the new tables).
INSERT INTO "dc_client_ops_managers" ("clientId", "userId", "position")
SELECT "id", "opsManagerId", 0 FROM "dc_clients" WHERE "opsManagerId" IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO "dc_client_teams" ("clientId", "teamId", "position")
SELECT "id", "teamId", 0 FROM "dc_clients" WHERE "teamId" IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO "dc_client_sales_teams" ("clientId", "teamId", "position")
SELECT "id", "salesTeamId", 0 FROM "dc_clients" WHERE "salesTeamId" IS NOT NULL
ON CONFLICT DO NOTHING;

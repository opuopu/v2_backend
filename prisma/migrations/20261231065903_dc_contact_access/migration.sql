-- CreateTable
CREATE TABLE "dc_contact_access" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "grantedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_contact_access_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dc_contact_access_userId_idx" ON "dc_contact_access"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "dc_contact_access_clientId_userId_key" ON "dc_contact_access"("clientId", "userId");

-- AddForeignKey
ALTER TABLE "dc_contact_access" ADD CONSTRAINT "dc_contact_access_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_contact_access" ADD CONSTRAINT "dc_contact_access_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_contact_access" ADD CONSTRAINT "dc_contact_access_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

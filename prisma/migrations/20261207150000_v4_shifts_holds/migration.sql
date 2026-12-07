-- ADR 0060 / T-274: shifts and holding. Additive only: one new enum, four new tables.

-- CreateEnum
CREATE TYPE "HoldEndReason" AS ENUM ('END_SHIFT', 'LOGOUT', 'LEAD_RELEASE', 'TAKEN_OVER', 'AUTO_SHIFT_END');

-- CreateTable
CREATE TABLE "shifts" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_sessions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "shiftId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "plannedEndAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endedReason" "HoldEndReason",

    CONSTRAINT "shift_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profile_holds" (
    "id" UUID NOT NULL,
    "profileId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "shiftId" UUID NOT NULL,
    "shiftSessionId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endedReason" "HoldEndReason",
    "endedById" UUID,
    "isTemporary" BOOLEAN NOT NULL DEFAULT false,
    "grantedById" UUID,

    CONSTRAINT "profile_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profile_allows" (
    "id" UUID NOT NULL,
    "profileId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "addedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_allows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shifts_name_key" ON "shifts"("name");

-- CreateIndex
CREATE INDEX "shift_sessions_userId_startedAt_idx" ON "shift_sessions"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "shift_sessions_endedAt_plannedEndAt_idx" ON "shift_sessions"("endedAt", "plannedEndAt");

-- CreateIndex
CREATE INDEX "profile_holds_userId_endedAt_idx" ON "profile_holds"("userId", "endedAt");

-- CreateIndex
CREATE INDEX "profile_holds_shiftSessionId_idx" ON "profile_holds"("shiftSessionId");

-- CreateIndex
CREATE INDEX "profile_holds_profileId_startedAt_idx" ON "profile_holds"("profileId", "startedAt");

-- CreateIndex
CREATE INDEX "profile_allows_userId_idx" ON "profile_allows"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "profile_allows_profileId_userId_key" ON "profile_allows"("profileId", "userId");

-- Partial unique indexes (ADR 0060 §5.1). Prisma cannot express them, so they live only here.
CREATE UNIQUE INDEX "shift_sessions_one_open_per_user" ON "shift_sessions"("userId") WHERE "endedAt" IS NULL;

CREATE UNIQUE INDEX "profile_holds_one_open_per_profile" ON "profile_holds"("profileId") WHERE "endedAt" IS NULL;

-- AddForeignKey
ALTER TABLE "shift_sessions" ADD CONSTRAINT "shift_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shift_sessions" ADD CONSTRAINT "shift_sessions_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_shiftSessionId_fkey" FOREIGN KEY ("shiftSessionId") REFERENCES "shift_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_endedById_fkey" FOREIGN KEY ("endedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_holds" ADD CONSTRAINT "profile_holds_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_allows" ADD CONSTRAINT "profile_allows_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_allows" ADD CONSTRAINT "profile_allows_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_allows" ADD CONSTRAINT "profile_allows_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ADR 0122: BDT members the Super Admin lets manage profiles. Additive; everyone starts without it.
ALTER TABLE "users" ADD COLUMN "profile_access" BOOLEAN NOT NULL DEFAULT false;

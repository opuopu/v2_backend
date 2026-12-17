-- ADR 0099: email is optional. Login is by employee ID. It stays unique when set. No data changes.
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;

import "dotenv/config";
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from "../../generated/prisma/client";
import { PG_SESSION_OPTIONS } from './pgSession';

const connectionString = `${process.env.DATABASE_URL}`

// Connections this process may hold open. ADR 0051 (T-236): production sets DB_POOL_MAX=15 for the API and 10
// for the worker; with pg-boss's 5 each the total is 35 of max_connections 100 (runbook, "Connection budget").
const max = Number(process.env.DB_POOL_MAX) > 0 ? Number(process.env.DB_POOL_MAX) : 20

const adapter = new PrismaPg({ connectionString, max, ...PG_SESSION_OPTIONS })
// ADR 0110: in a burst (300 messages a second) a transaction may wait a few seconds for a connection. Waiting is
// better than a "server busy" error, so the wait and run limits are 10 s instead of Prisma's 2 s and 5 s.
const prisma = new PrismaClient({ adapter, transactionOptions: { maxWait: 10_000, timeout: 10_000 } })

export { prisma }





import "dotenv/config";
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from "../../generated/prisma/client";

const connectionString = `${process.env.DATABASE_URL}`

// Connections this process may hold open. ADR 0051 (T-236): production sets DB_POOL_MAX=15 for the API and 10
// for the worker; with pg-boss's 5 each the total is 35 of max_connections 100 (runbook, "Connection budget").
const max = Number(process.env.DB_POOL_MAX) > 0 ? Number(process.env.DB_POOL_MAX) : 20

const adapter = new PrismaPg({ connectionString, max })
const prisma = new PrismaClient({ adapter })

export { prisma }





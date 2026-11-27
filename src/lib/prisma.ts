import "dotenv/config";
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from "../../generated/prisma/client";

const connectionString = `${process.env.DATABASE_URL}`

// Connections the API may hold open. 20 serves a reconnect of 300 people in a few seconds; keep it below
// the database's max_connections minus the worker's and Centrifugo's share.
const max = Number(process.env.DB_POOL_MAX) > 0 ? Number(process.env.DB_POOL_MAX) : 20

const adapter = new PrismaPg({ connectionString, max })
const prisma = new PrismaClient({ adapter })

export { prisma }





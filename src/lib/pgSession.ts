/**
 * ADR 0110: every database session runs in UTC. With relationJoins a nested row comes back as JSON, and Prisma reads a
 * timestamptz in it wrongly when the server's time zone is not UTC (a local Asia/Dhaka server gave dates 6 h early).
 * Every PrismaPg adapter, in the code and in the tests, takes these options.
 */
export const PG_SESSION_OPTIONS = { options: '-c TimeZone=UTC' } as const;

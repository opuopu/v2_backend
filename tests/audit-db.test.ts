import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { writeAudit } from '../src/lib/audit';
import { createTestPrisma } from './helpers/db';

const prisma = createTestPrisma();

afterAll(async () => {
  await prisma.$disconnect();
});

describe('writeAudit', () => {
  it('rolls the audit row back with its transaction', async () => {
    const entityId = `test-rollback-${randomUUID()}`;

    await expect(
      prisma.$transaction(async (tx) => {
        const row = await writeAudit(tx, { entity: 'USER', entityId, action: 'CREATE' });
        expect(typeof row.id).toBe('bigint');
        expect(await tx.auditLog.count({ where: { entityId } })).toBe(1);
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    expect(await prisma.auditLog.count({ where: { entityId } })).toBe(0);
  });
});

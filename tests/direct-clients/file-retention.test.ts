import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { prisma } from '../../src/lib/prisma';
import { removeOldDcFiles } from '../../src/modules/File/file.retention';

// Direct Clients files go DC_FILE_RETENTION_DAYS (90) after they arrived; the message and the file's name and size stay.
const DAY = 86_400_000;
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * DAY);
let clientId = '';
const ids = { old: '', young: '', oldMsg: 0n, youngMsg: 0n };

beforeAll(async () => {
  const client = await prisma.directClient.create({
    data: { name: 'Nadia Rahman', whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Shop photos' },
  });
  clientId = client.id;
  const file = async (days: number, name: string, mimeType: string) => {
    const m = await prisma.dcMessage.create({ data: { clientId, direction: 'IN', kind: 'FILE', createdAt: ago(days) } });
    const a = await prisma.dcAttachment.create({
      data: { messageId: m.id, storageKey: `DC_FILE/${randomUUID()}`, fileName: name, mimeType, size: 48_000, state: 'READY', createdAt: ago(days) },
    });
    return { m: m.id, a: a.id };
  };
  const old = await file(91, 'invoice.pdf', 'application/pdf');
  const young = await file(89, 'voice-note.ogg', 'audio/ogg');
  Object.assign(ids, { old: old.a, oldMsg: old.m, young: young.a, youngMsg: young.m });
});

afterAll(async () => {
  if (clientId) await prisma.directClient.delete({ where: { id: clientId } });
});

describe('Direct Clients file retention', () => {
  it('removes a 91-day-old file, keeps an 89-day-old one, and keeps the messages', async () => {
    const removedKeys: string[] = [];
    const res = await removeOldDcFiles(now, { clientIds: [clientId], remove: async (key) => void removedKeys.push(key) });
    expect(res).toEqual({ removed: 1, failed: 0 });
    expect(removedKeys).toHaveLength(1);

    const old = await prisma.dcAttachment.findUniqueOrThrow({ where: { id: ids.old } });
    expect(old).toMatchObject({ storageKey: null, fileName: 'invoice.pdf', size: 48_000, state: 'READY' });
    const young = await prisma.dcAttachment.findUniqueOrThrow({ where: { id: ids.young } });
    expect(young.storageKey).toMatch(/^DC_FILE\//);

    expect(await prisma.dcMessage.count({ where: { id: { in: [ids.oldMsg, ids.youngMsg] } } })).toBe(2);
  });

  it('does nothing the second time', async () => {
    const res = await removeOldDcFiles(now, { clientIds: [clientId], remove: async () => undefined });
    expect(res).toEqual({ removed: 0, failed: 0 });
  });

  it('keeps the key when deleting the stored file fails, so the next night tries again', async () => {
    const res = await removeOldDcFiles(new Date(now.getTime() + 2 * DAY), {
      clientIds: [clientId],
      remove: async () => {
        throw new Error('storage down');
      },
    });
    expect(res).toEqual({ removed: 0, failed: 1 });
    const young = await prisma.dcAttachment.findUniqueOrThrow({ where: { id: ids.young } });
    expect(young.storageKey).toMatch(/^DC_FILE\//);
  });
});

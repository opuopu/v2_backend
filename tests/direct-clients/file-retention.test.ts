import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { prisma } from '../../src/lib/prisma';
import { removeDcUnsentUploads, removeOldDcFiles } from '../../src/modules/File/file.retention';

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

describe('a file that keeps failing does not hold back the others', () => {
  let other = '';
  const keys: string[] = [];
  beforeAll(async () => {
    const c = await prisma.directClient.create({
      data: { name: 'Karim Hossain', whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Menu cards' },
    });
    other = c.id;
    for (const days of [120, 110, 100]) {
      const m = await prisma.dcMessage.create({ data: { clientId: other, direction: 'IN', kind: 'FILE', createdAt: ago(days) } });
      const key = `DC_FILE/${randomUUID()}`;
      keys.push(key);
      await prisma.dcAttachment.create({ data: { messageId: m.id, storageKey: key, fileName: `menu-${days}.jpg`, mimeType: 'image/jpeg', size: 9_000, state: 'READY', createdAt: ago(days) } });
    }
  });
  afterAll(async () => {
    if (other) await prisma.directClient.delete({ where: { id: other } });
  });

  it('passes over the oldest file when it fails and removes the newer ones in the same run', async () => {
    const res = await removeOldDcFiles(now, {
      clientIds: [other],
      page: 1,
      remove: async (key) => {
        if (key === keys[0]) throw new Error('access denied');
      },
    });
    expect(res).toEqual({ removed: 2, failed: 1 });
    const left = await prisma.dcAttachment.findMany({ where: { message: { clientId: other }, storageKey: { not: null } }, select: { storageKey: true } });
    expect(left).toEqual([{ storageKey: keys[0] }]);
  });
});

describe('unsent uploads', () => {
  const held = `direct-clients/${randomUUID()}/up/${randomUUID()}/${randomUUID()}/sent.pdf`;
  let holder = '';
  beforeAll(async () => {
    const c = await prisma.directClient.create({
      data: { name: 'Sadia Akter', whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Logo' },
    });
    holder = c.id;
    const m = await prisma.dcMessage.create({ data: { clientId: holder, direction: 'OUT', kind: 'FILE', sendStatus: 'SENT' } });
    await prisma.dcAttachment.create({ data: { messageId: m.id, storageKey: held, fileName: 'sent.pdf', mimeType: 'application/pdf', size: 100, state: 'READY' } });
  });
  afterAll(async () => {
    if (holder) await prisma.directClient.delete({ where: { id: holder } });
  });

  const unsentOld = 'direct-clients/c1/up/u1/k1/draft.png';
  const unsentNew = 'direct-clients/c1/up/u1/k2/just-now.png';
  const inbound = 'direct-clients/c1/abc-photo.jpg';
  const list = async () => ({
    items: [
      { key: unsentOld, lastModified: ago(2) },
      { key: unsentNew, lastModified: new Date(now.getTime() - 3_600_000) },
      { key: held, lastModified: ago(5) },
      { key: inbound, lastModified: ago(5) },
    ],
  });

  it('removes an upload no message holds once it is a day old; keeps sent, fresh and received files', async () => {
    const gone: string[] = [];
    const res = await removeDcUnsentUploads(now, { list, remove: async (k) => void gone.push(k) });
    expect(res).toEqual({ removed: 1, failed: 0 });
    expect(gone).toEqual([unsentOld]);
  });

  it('only counts when dry', async () => {
    const gone: string[] = [];
    expect(await removeDcUnsentUploads(now, { list, dry: true, remove: async (k) => void gone.push(k) })).toEqual({ removed: 1, failed: 0 });
    expect(gone).toEqual([]);
  });

  it('reads every page of the list', async () => {
    const pages: Record<string, { items: { key: string; lastModified: Date }[]; next?: string }> = {
      first: { items: [{ key: 'direct-clients/c2/up/u/k/a.png', lastModified: ago(3) }], next: 'p2' },
      p2: { items: [{ key: 'direct-clients/c2/up/u/k/b.png', lastModified: ago(3) }] },
    };
    const gone: string[] = [];
    await removeDcUnsentUploads(now, { list: async (_p, next) => pages[next ?? 'first'], remove: async (k) => void gone.push(k) });
    expect(gone).toEqual(['direct-clients/c2/up/u/k/a.png', 'direct-clients/c2/up/u/k/b.png']);
  });
});

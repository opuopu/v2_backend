import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SafeUserRow, toSafeUser } from '../src/lib/safeUser';
import globalErrorHandler from '../src/middlewares/globalErrorhandler';
import validateRequest from '../src/middlewares/validateRequest';
import { jsonReplacer } from '../src/utils/jsonReplacer';
import { getPagination, MAX_PAGE_SIZE, paginationQuery } from '../src/utils/pagination';

describe('toSafeUser', () => {
  const row = {
    id: 'u-1',
    employeeId: 'E-100',
    fullName: 'Rahim Uddin',
    email: 'rahim@example.com',
    passwordHash: '$2b$10$secret',
    sessionVersion: 3,
    systemRole: 'SUPER_ADMIN',
    designation: { name: 'Executive', id: 'd-1', createdById: 'x' },
    memberships: [
      {
        position: 'MEMBER',
        user: { email: 'nested@example.com', passwordHash: 'nested' },
        unit: {
          name: 'Team A',
          type: 'TEAM',
          parent: {
            name: 'Line 1',
            type: 'SERVICE_LINE',
            parent: { name: 'Operation', type: 'DEPARTMENT', parent: null },
          },
        },
      },
    ],
  } as unknown as SafeUserRow;

  it('returns only the allowed fields', () => {
    expect(toSafeUser(row)).toEqual({
      id: 'u-1',
      name: 'Rahim Uddin',
      employeeId: 'E-100',
      designation: 'Executive',
      teamName: 'Team A',
      serviceLineName: 'Line 1',
      departmentName: 'Operation',
    });
  });

  it('never outputs email or passwordHash, whatever it is given', () => {
    const text = JSON.stringify(toSafeUser(row));
    expect(text).not.toMatch(/email|passwordHash|example\.com|secret|nested/i);
  });

  it('handles a user with no designation or memberships', () => {
    const bare = { id: 'u-2', employeeId: 'E-2', fullName: 'B', designation: null, memberships: [] };
    expect(toSafeUser(bare as SafeUserRow)).toEqual({
      id: 'u-2',
      name: 'B',
      employeeId: 'E-2',
      designation: null,
      teamName: null,
      serviceLineName: null,
      departmentName: null,
    });
  });
});

describe('pagination', () => {
  it('caps the page size at 100', () => {
    expect(getPagination({ page: 2, limit: 5000 })).toEqual({ page: 2, limit: 100, skip: 100, take: 100 });
    expect(paginationQuery.parse({ limit: '250' }).limit).toBe(MAX_PAGE_SIZE);
  });

  it('uses safe defaults', () => {
    expect(getPagination()).toMatchObject({ page: 1, skip: 0 });
    expect(getPagination({ page: -3, limit: 0 }).page).toBe(1);
  });
});

describe('validateRequest', () => {
  const app = express();
  app.get(
    '/items/:id',
    validateRequest(z.object({ params: z.object({ id: z.string().uuid() }), query: paginationQuery.strict() })),
    (req, res) => {
      res.json({ params: req.params, query: req.query });
    },
  );
  app.use(globalErrorHandler);

  const id = '3f2a1d2e-1111-4222-8333-444455556666';

  it('rejects a bad query string', async () => {
    const res = await request(app).get(`/items/${id}?limit=abc`);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects a bad route param', async () => {
    const res = await request(app).get('/items/not-a-uuid');
    expect(res.status).toBe(400);
  });

  it('writes the parsed query back', async () => {
    const res = await request(app).get(`/items/${id}?page=2&limit=500`);
    expect(res.status).toBe(200);
    expect(res.body.query).toEqual({ page: 2, limit: 100 });
  });
});

describe('jsonReplacer', () => {
  it('sends BigInt as a string', () => {
    expect(JSON.stringify({ id: BigInt(42) }, jsonReplacer)).toBe('{"id":"42"}');
  });
});

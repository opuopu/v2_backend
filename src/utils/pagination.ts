import { z } from 'zod';

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 20;

// Query-string schema; use inside a validateRequest schema as `query: paginationQuery`.
export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_PAGE_SIZE)
    .transform((n) => Math.min(n, MAX_PAGE_SIZE)),
});

export type PaginationInput = { page?: number; limit?: number };

export const getPagination = (input: PaginationInput = {}) => {
  const page = Math.max(1, Math.floor(Number(input.page) || 1));
  const rawLimit = Math.floor(Number(input.limit) || DEFAULT_PAGE_SIZE);
  const limit = Math.min(Math.max(1, rawLimit), MAX_PAGE_SIZE);
  return { page, limit, skip: (page - 1) * limit, take: limit };
};

export const buildMeta = (page: number, limit: number, total: number) => ({
  page,
  limit,
  total,
  totalPage: Math.ceil(total / limit),
});

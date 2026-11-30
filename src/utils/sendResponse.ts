import { Response } from 'express';

type TResponse<T> = {
  statusCode: number;
  success: boolean;
  message?: string;
  data: T;
  meta?:
    | {
        page: number;
        limit: number;
        total: number;
        totalPage: number;
      }
    // ADR 0041: cursor pages.
    | { limit: number; nextCursor: string | null; at?: string; changedIds?: string[] };
};

const sendResponse = <T>(res: Response, data: TResponse<T>) => {
  res.status(data?.statusCode).json({
    success: data.success,
    message: data.message,
    data: data.data,
    meta: data.meta && data.meta,
  });
};

export default sendResponse;

import { NextFunction, Request, Response } from 'express';
import { AnyZodObject } from 'zod';
import catchAsync from '../utils/catchAsync';

// Validates body, cookies, route params and query string. Only the parts the schema
// declares are written back; the rest of the request is left as it was.
const validateRequest = (schema: AnyZodObject) => {
  return catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    const parsed = await schema.parseAsync({
      body: req.body,
      cookies: req.cookies,
      params: req.params,
      query: req.query,
    });

    if (parsed.body !== undefined) req.body = parsed.body;
    if (parsed.cookies !== undefined) req.cookies = parsed.cookies;
    if (parsed.params !== undefined) req.params = parsed.params;
    if (parsed.query !== undefined) req.query = parsed.query;

    next();
  });
};

export default validateRequest;

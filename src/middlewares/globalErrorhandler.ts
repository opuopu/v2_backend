/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable no-unused-vars */
import { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import config from '../config';
import AppError from '../errors/AppError';
import { isOverloadError, OVERLOAD_MESSAGE, RETRY_AFTER_SECONDS } from '../errors/handleOverloadError';
import handlePrismaError from '../errors/handlePrismaError';
import handlePrismaValidationError from '../errors/handlePrismaValidationError';
import handleZodError from '../errors/handleZodError';
import { reportError } from '../lib/sentry';
import { TErrorSources } from '../interface/error';

const globalErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // Setting default values
  let statusCode = 500;
  let message = 'Something went wrong!';
  let errorSources: TErrorSources = [
    {
      path: '',
      message: 'Something went wrong',
    },
  ];

  // Database overload: a clean, retryable answer that never carries SQL or stack text.
  if (!(err instanceof ZodError) && !(err instanceof AppError) && isOverloadError(err)) {
    return res
      .status(503)
      .set('Retry-After', String(RETRY_AFTER_SECONDS))
      .json({ success: false, message: OVERLOAD_MESSAGE, errorSources: [{ path: '', message: OVERLOAD_MESSAGE }], stack: null });
  }
  // Zod validation errors
  if (err instanceof ZodError) {
    const simplifiedError = handleZodError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Known Request Errors (constraint violations, not found, etc.)
  else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const simplifiedError = handlePrismaError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Validation Errors (schema mismatch)
  else if (err instanceof Prisma.PrismaClientValidationError) {
    const simplifiedError = handlePrismaValidationError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Initialization Error
  else if (err instanceof Prisma.PrismaClientInitializationError) {
    statusCode = 503;
    message = 'Database Connection Error';
    errorSources = [
      {
        path: '',
        message: 'Unable to connect to the database',
      },
    ];
  }
  // Custom App Error
  else if (err instanceof AppError) {
    statusCode = err?.statusCode;
    message = err.message;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  }






  // Generic Error
  else if (err instanceof Error) {
    message = err.message;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  }

  // ADR 0114: only what we did not expect (5xx) goes to Sentry; a refused request is not an error of ours.
  if (statusCode >= 500) {
    reportError(err, {
      method: req.method,
      path: req.route?.path ? `${req.baseUrl}${req.route.path}` : req.originalUrl.split('?')[0],
      userId: (req as unknown as { user?: { id?: string } }).user?.id,
    });
  }

  // Ultimate return
  return res.status(statusCode).json({
    success: false,
    message,
    ...(err instanceof AppError && err.code ? { code: err.code } : {}),
    errorSources,
    err,
    stack: config.NODE_ENV === 'development' ? err?.stack : null,
  });
};

export default globalErrorHandler;

/*
Response Pattern:
{
  success: false,
  message: "Error message",
  errorSources: [
    {
      path: "field_name",
      message: "Specific error message"
    }
  ],
  stack: "..." // Only in development
}
*/

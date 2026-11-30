class AppError extends Error {
  public statusCode: number;
  /** A machine-readable reason the frontend can act on, sent as `code` in the error body. */
  public code?: string;

  constructor(statusCode: number, message: string, stack = '', code?: string) {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;

    if (stack) {
      this.stack = stack;
    } else {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export default AppError;

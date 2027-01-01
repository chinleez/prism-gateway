import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZodType } from 'zod';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Record<string, string>;

  constructor(status: number, message: string, code = 'request_error', fields?: Record<string, string>) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

/** Parses a request body with zod and throws a 400 HttpError on failure. */
export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      if (!fields[key]) fields[key] = issue.message;
    }
    const first = result.error.issues[0];
    const message = first ? `${first.path.length ? `${first.path.join('.')}：` : ''}${first.message}` : '请求参数不合法';
    throw new HttpError(400, message, 'validation_error', fields);
  }
  return result.data;
}

export function sendAdminError(
  res: Response,
  status: number,
  message: string,
  code = 'request_error',
  fields?: Record<string, string>,
): void {
  if (res.headersSent) return;
  res.status(status).json({ error: { message, code, ...(fields ? { fields } : {}) } });
}

export interface OpenAIErrorInfo {
  message: string;
  type: string;
  code: string | null;
  param?: string | null;
}

export function sendOpenAIError(
  res: Response,
  status: number,
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
  param: string | null = null,
): void {
  if (res.headersSent) return;
  res.status(status).json({ error: { message, type, param, code } });
}

/** Removes common credential patterns before an upstream error is stored or shown. */
export function redactSecrets(input: string): string {
  return input
    .replace(/\b(sk-[A-Za-z0-9_-]{6,}|sk-ant-[A-Za-z0-9_-]{6,}|sk-or-v1-[A-Za-z0-9_-]{6,}|sk-prism-[A-Za-z0-9_-]{6,})\b/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/("?(?:api[_-]?key|authorization|x-api-key)"?\s*[:=]\s*"?)([^"\s,}]+)/gi, '$1[redacted]');
}

export function truncate(input: string, max: number): string {
  const text = input.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

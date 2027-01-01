import type { ApiKeyRow } from './db.js';

export interface AdminSession {
  username: string;
  sessionHash: string;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      admin?: AdminSession;
      apiKey?: ApiKeyRow;
      apiKeyName?: string;
    }
  }
}

export {};

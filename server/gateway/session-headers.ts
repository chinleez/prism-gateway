import { createHash, randomUUID } from 'node:crypto';

const SESSION_HEADER_CANDIDATES = [
  'commandcode-session-id',
  'x-claude-code-session-id',
  'session-id',
  'session_id',
  'x-session-affinity',
  'x-deepseek-harness-session-id',
  'agent-session-id',
  'x-client-session-id',
  'x-session-id',
];

const PRINTABLE_ASCII_RE = /^[\x20-\x7E]{1,256}$/;

export function isCommandCodeUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'commandcode.ai' || host.endsWith('.commandcode.ai');
  } catch {
    return false;
  }
}

function needsSessionHeader(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.replace(/\/+$/, '');
    return /\/(chat\/completions|messages|responses)(\/compact)?$/i.test(pathname);
  } catch {
    return false;
  }
}

function readHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | null {
  if (!headers) return null;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) return raw[0].trim();
  return null;
}

function toAsciiSessionId(raw: string, salt: string): string {
  const trimmed = raw.trim();
  if (PRINTABLE_ASCII_RE.test(trimmed)) return trimmed;
  return createHash('sha256').update(`${salt}\0${trimmed}`).digest('hex');
}

function extractFirstUserContent(body: Record<string, unknown>): string | null {
  if (Array.isArray(body.messages)) {
    for (const item of body.messages) {
      if (item && typeof item === 'object' && (item as { role?: unknown }).role === 'user') {
        return JSON.stringify((item as { content?: unknown }).content ?? '');
      }
    }
  }
  if (typeof body.input === 'string' && body.input.trim()) return body.input;
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && typeof item === 'object' && (item as { role?: unknown }).role !== 'assistant') {
        return JSON.stringify(item);
      }
    }
  }
  return null;
}

/** Resolves a stable per-conversation session id for Command Code (ASCII <=256 chars). */
export function resolveCommandCodeSessionId(
  body: unknown,
  clientHeaders: Record<string, string | string[] | undefined> | undefined,
  salt = '',
): string {
  for (const name of SESSION_HEADER_CANDIDATES) {
    const val = readHeader(clientHeaders, name);
    if (val) return toAsciiSessionId(val, salt);
  }

  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    if (typeof rec.prompt_cache_key === 'string' && rec.prompt_cache_key.trim()) {
      return toAsciiSessionId(rec.prompt_cache_key, salt);
    }
    if (rec.metadata && typeof rec.metadata === 'object') {
      const uid = (rec.metadata as Record<string, unknown>).user_id;
      if (typeof uid === 'string' && uid.trim()) return toAsciiSessionId(uid, salt);
    }
    if (typeof rec.user === 'string' && rec.user.trim()) {
      return toAsciiSessionId(rec.user, salt);
    }
    const firstUser = extractFirstUserContent(rec);
    if (firstUser) {
      return createHash('sha256').update(`${salt}\0${firstUser}`).digest('hex').slice(0, 32);
    }
  }
  return randomUUID();
}

/**
 * Stable per-conversation key for sticky routing (affinity), independent of upstream host.
 * Order: client session headers -> body prompt_cache_key -> previous_response_id ->
 * metadata.user_id -> user.
 * Only identifiers explicitly tied to a conversation/user are used: anonymous requests without
 * any of these return null so plain round-robin load balancing is not skewed by identical prompts.
 */
export function deriveSessionKey(
  body: unknown,
  clientHeaders: Record<string, string | string[] | undefined> | undefined,
  salt = '',
): string | null {
  for (const name of SESSION_HEADER_CANDIDATES) {
    const val = readHeader(clientHeaders, name);
    if (val) return `h:${toAsciiSessionId(val, salt)}`;
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.prompt_cache_key === 'string' && rec.prompt_cache_key.trim()) {
      return `k:${toAsciiSessionId(rec.prompt_cache_key, salt)}`;
    }
    if (typeof rec.previous_response_id === 'string' && rec.previous_response_id.trim()) {
      return `r:${toAsciiSessionId(rec.previous_response_id, salt)}`;
    }
    if (rec.metadata && typeof rec.metadata === 'object') {
      const uid = (rec.metadata as Record<string, unknown>).user_id;
      if (typeof uid === 'string' && uid.trim()) return `u:${toAsciiSessionId(uid, salt)}`;
    }
    if (typeof rec.user === 'string' && rec.user.trim()) return `u:${toAsciiSessionId(rec.user, salt)}`;
  }
  return null;
}

/** Adds CommandCode-Session-Id header for Command Code session-required endpoints. */
export function applyUpstreamSessionHeaders(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  clientHeaders: Record<string, string | string[] | undefined> | undefined,
  salt = '',
): Record<string, string> {
  if (!isCommandCodeUrl(url) || !needsSessionHeader(url)) return headers;

  const explicitExtra = headers['commandcode-session-id'] ?? headers['CommandCode-Session-Id'];
  const clientProvided = SESSION_HEADER_CANDIDATES.some((name) => readHeader(clientHeaders, name) !== null);

  let sessionId: string;
  if (!clientProvided && typeof explicitExtra === 'string' && PRINTABLE_ASCII_RE.test(explicitExtra.trim())) {
    sessionId = explicitExtra.trim();
  } else {
    sessionId = resolveCommandCodeSessionId(body, clientHeaders, salt);
  }

  const out = { ...headers };
  delete out['commandcode-session-id'];
  delete out['CommandCode-Session-Id'];
  out['CommandCode-Session-Id'] = sessionId;
  return out;
}

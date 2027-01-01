export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Cache-hit input tokens when reported by upstream (absent when upstream omits cache info). */
  cached_tokens?: number;
  /** Cache write / creation input tokens when reported. */
  cache_write_tokens?: number;
}

export interface SseEvent {
  event: string | null;
  data: string;
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Extracts OpenAI-style usage ({ prompt_tokens, completion_tokens, total_tokens }). */
export function extractOpenAIUsage(json: unknown): Usage | null {
  if (!json || typeof json !== 'object') return null;
  const usage = (json as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : undefined;
  const cachedRaw = details?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens;
  const missRaw = u.prompt_cache_miss_tokens;
  const hasMiss = typeof missRaw === 'number' && Number.isFinite(missRaw);
  const promptBase = toCount(u.prompt_tokens);
  const prompt = promptBase > 0 ? promptBase : (typeof cachedRaw === 'number' ? toCount(cachedRaw) + (hasMiss ? toCount(missRaw) : 0) : promptBase);
  const completion = toCount(u.completion_tokens);
  const total = toCount(u.total_tokens) || prompt + completion;
  const out: Usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
  if (typeof cachedRaw === 'number' && Number.isFinite(cachedRaw)) {
    out.cached_tokens = Math.max(0, Math.round(cachedRaw));
  }
  const writeRaw = details?.cache_write_tokens ?? u.cache_creation_input_tokens ?? u.prompt_cache_write_tokens;
  if (typeof writeRaw === 'number' && Number.isFinite(writeRaw)) {
    out.cache_write_tokens = Math.max(0, Math.round(writeRaw));
  }
  return out;
}

export function sseData(data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}

function parseSseBlock(block: string): SseEvent | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0 && event === null) return null;
  return { event, data: dataLines.join('\n') };
}

/**
 * Incremental Server-Sent Events parser for a web ReadableStream.
 * Handles events split across network chunks, CRLF line endings and multi-line data.
 */
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseBlock(block);
        if (parsed) yield parsed;
        boundary = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, '\n');
    for (const block of buffer.split('\n\n')) {
      const parsed = parseSseBlock(block);
      if (parsed) yield parsed;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Passively inspects an OpenAI-compatible SSE byte stream to collect the final usage
 * (and any in-band error object) without altering what is forwarded to the client.
 */
export class OpenAIStreamTracker {
  usage: Usage | null = null;
  error: string | null = null;
  private readonly decoder = new TextDecoder();
  private buffer = '';

  push(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.drainLines(false);
  }

  end(): void {
    this.buffer += this.decoder.decode();
    this.drainLines(true);
  }

  private drainLines(flush: boolean): void {
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.inspectLine(this.buffer.slice(0, newline).replace(/\r$/, ''));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
    if (flush && this.buffer.trim().length > 0) {
      this.inspectLine(this.buffer.trim());
      this.buffer = '';
    }
  }

  private inspectLine(line: string): void {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const usage = extractOpenAIUsage(parsed);
      if (usage) this.usage = usage;
      if (parsed.error) {
        const err = parsed.error;
        if (typeof err === 'string') this.error = err;
        else if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
          this.error = (err as { message: string }).message;
        } else {
          this.error = '上游在流式响应中返回了错误';
        }
      }
    } catch {
      // Ignore keep-alives or non-JSON data lines.
    }
  }
}

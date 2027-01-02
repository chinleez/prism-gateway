import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { extractOpenAIUsage, parseSSE, type Usage } from './sse.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function anthropicEvent(event: string, payload: unknown): string {
  const data = JSON.stringify(payload);
  return `event: ${event}\ndata: ${data}\n\n`;
}

export function anthropicErrorTypeFromStatus(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 529 || status === 503) return 'overloaded_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

export function sendAnthropicError(res: Response, status: number, message: string, type?: string): void {
  if (res.headersSent) return;
  res.status(status).json({
    type: 'error',
    error: { type: type ?? anthropicErrorTypeFromStatus(status), message },
  });
}

export function anthropicErrorSse(message: string, type = 'api_error'): string {
  return anthropicEvent('error', { type: 'error', error: { type, message } });
}

/** Extracts { prompt_tokens, completion_tokens, total_tokens } from an Anthropic Messages response. */
export function extractAnthropicUsage(json: unknown): Usage | null {
  if (!isRecord(json) || !isRecord(json.usage)) return null;
  const u = json.usage;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  const input =
    num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
  const output = num(u.output_tokens);
  if (input === 0 && output === 0 && u.input_tokens === undefined && u.output_tokens === undefined) return null;
  const out: Usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  if (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined) {
    out.cached_tokens = num(u.cache_read_input_tokens);
    out.cache_write_tokens = num(u.cache_creation_input_tokens);
  }
  return out;
}

/** Incremental usage tracker for byte-passthrough Anthropic SSE streams. */
export function createAnthropicUsageTracker(): {
  push: (chunk: Uint8Array) => void;
  usage: () => Usage | null;
} {
  const decoder = new TextDecoder();
  let buffer = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let hasCacheInfo = false;
  let sawAny = false;

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const json = JSON.parse(raw) as Json;
      if (!isRecord(json)) return;
      // `message_start` nests usage under `message.usage`; `message_delta` has top-level `usage`.
      const u =
        json.type === 'message_start' && isRecord(json.message) && isRecord(json.message.usage)
          ? json.message.usage
          : isRecord(json.usage)
            ? json.usage
            : null;
      if (!u) return;
      if (typeof u.input_tokens === 'number' || typeof u.cache_creation_input_tokens === 'number') {
        inputTokens =
          (typeof u.input_tokens === 'number' ? Math.round(u.input_tokens) : 0) +
          (typeof u.cache_creation_input_tokens === 'number' ? Math.round(u.cache_creation_input_tokens) : 0) +
          (typeof u.cache_read_input_tokens === 'number' ? Math.round(u.cache_read_input_tokens) : 0);
      }
      if (typeof u.output_tokens === 'number') outputTokens = Math.max(outputTokens, Math.round(u.output_tokens));
      if (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined) {
        hasCacheInfo = true;
        cachedTokens = typeof u.cache_read_input_tokens === 'number' ? Math.round(u.cache_read_input_tokens) : cachedTokens;
        cacheWriteTokens =
          typeof u.cache_creation_input_tokens === 'number' ? Math.round(u.cache_creation_input_tokens) : cacheWriteTokens;
      }
      sawAny = true;
    } catch {
      // ignore malformed lines
    }
  };

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    },
    usage() {
      if (buffer) handleLine(buffer);
      buffer = '';
      if (!sawAny) return null;
      const out: Usage = {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      };
      if (hasCacheInfo) {
        out.cached_tokens = cachedTokens;
        out.cache_write_tokens = cacheWriteTokens;
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic request -> OpenAI Chat Completions request
// ---------------------------------------------------------------------------

function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function imageToDataUriOrUrl(block: Json): string | null {
  if (!isRecord(block.source)) return null;
  const source = block.source;
  if (source.type === 'base64' && typeof source.data === 'string') {
    const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png';
    return `data:${mediaType};base64,${source.data}`;
  }
  if (source.type === 'url' && typeof source.url === 'string') return source.url;
  return null;
}

/** Converts an Anthropic Messages request body into an OpenAI Chat Completions body. */
export function anthropicToOpenAIRequest(body: Json, upstreamModel: string, stream: boolean): Json {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error('messages 不能为空');
  }

  const outMessages: Json[] = [];

  if (body.system !== undefined) {
    const systemText = textFromBlocks(body.system).trim();
    if (systemText) outMessages.push({ role: 'system', content: systemText });
  }

  for (const rawMsg of body.messages) {
    if (!isRecord(rawMsg)) continue;
    const role = rawMsg.role === 'assistant' ? 'assistant' : 'user';
    const content = rawMsg.content;
    if (typeof content === 'string') {
      if (content.length > 0) outMessages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    // Segments preserve ordering when tool_result blocks are mixed with text.
    let parts: Array<Json> = [];
    let hasImage = false;
    let toolCalls: Json[] = [];

    const flush = () => {
      const textOnly = parts
        .filter((p) => p.type === 'text')
        .map((p) => String(p.text ?? ''))
        .join('');
      const contentValue: unknown = hasImage ? parts : textOnly.length > 0 ? textOnly : toolCalls.length > 0 ? null : '';
      if (toolCalls.length > 0) {
        outMessages.push({ role: 'assistant', content: hasImage ? parts : textOnly || null, tool_calls: toolCalls });
      } else if (parts.length > 0) {
        outMessages.push({ role, content: contentValue });
      }
      parts = [];
      hasImage = false;
      toolCalls = [];
    };

    for (const rawBlock of content) {
      const block: Json = typeof rawBlock === 'string' ? { type: 'text', text: rawBlock } : isRecord(rawBlock) ? rawBlock : {};
      if (block.type === 'tool_result') {
        flush();
        outMessages.push({
          role: 'tool',
          tool_call_id: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
          content: textFromBlocks(block.content),
        });
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: typeof block.id === 'string' ? block.id : `call_${randomBytes(6).toString('hex')}`,
          type: 'function',
          function: {
            name: typeof block.name === 'string' ? block.name : '',
            arguments: JSON.stringify(isRecord(block.input) ? block.input : {}),
          },
        });
      } else if (block.type === 'image') {
        const url = imageToDataUriOrUrl(block);
        if (url) {
          hasImage = true;
          parts.push({ type: 'image_url', image_url: { url } });
        }
      } else if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'document') {
        parts.push({ type: 'text', text: '[附件文档内容]' });
      }
      // thinking / redacted_thinking blocks from prior turns are omitted for OpenAI upstreams.
    }
    flush();
  }

  if (outMessages.length === 0) throw new Error('messages 中没有可发送给上游的内容');

  const maxRaw = body.max_tokens;
  const maxTokens = typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 1024;
  const payload: Json = {
    model: upstreamModel,
    messages: outMessages,
    max_tokens: maxTokens,
    stream,
  };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools = body.tools
      .filter(isRecord)
      .filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: isRecord(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
        },
      }));
    if (tools.length > 0) payload.tools = tools;
  }

  if (isRecord(body.tool_choice)) {
    const tc = body.tool_choice;
    if (tc.type === 'auto') payload.tool_choice = 'auto';
    else if (tc.type === 'any') payload.tool_choice = 'required';
    else if (tc.type === 'none') payload.tool_choice = 'none';
    else if (tc.type === 'tool' && typeof tc.name === 'string') {
      payload.tool_choice = { type: 'function', function: { name: tc.name } };
    }
    if (tc.disable_parallel_tool_use === true) payload.parallel_tool_calls = false;
  }

  if (typeof body.temperature === 'number') payload.temperature = body.temperature;
  if (typeof body.top_p === 'number') payload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    payload.stop = body.stop_sequences.filter((s): s is string => typeof s === 'string');
  }
  if (isRecord(body.metadata) && typeof body.metadata.user_id === 'string') {
    payload.user = body.metadata.user_id;
  }
  // Map Anthropic thinking budget / effort config to OpenAI reasoning_effort for OpenAI-family upstreams.
  const thinking = isRecord(body.thinking) ? body.thinking : null;
  const outCfg = isRecord(body.output_config) ? body.output_config : null;
  if (outCfg && typeof outCfg.effort === 'string') {
    const eff = outCfg.effort.trim().toLowerCase();
    if (eff === 'low' || eff === 'medium' || eff === 'high') payload.reasoning_effort = eff;
    else if (eff === 'max') payload.reasoning_effort = 'high';
  }
  if (thinking && thinking.type === 'enabled') {
    const b = typeof thinking.budget_tokens === 'number' && Number.isFinite(thinking.budget_tokens) ? thinking.budget_tokens : 0;
    if (b > 0) payload.reasoning_effort = b <= 2048 ? 'low' : b <= 8192 ? 'medium' : 'high';
  } else if (thinking && thinking.type === 'disabled' && payload.reasoning_effort === undefined) {
    // 'low' is universally supported on OpenAI reasoning models ('none' is rejected by o3/o4-mini).
    payload.reasoning_effort = 'low';
  }

  if (stream) payload.stream_options = { include_usage: true };
  return payload;
}

// ---------------------------------------------------------------------------
// OpenAI response / SSE -> Anthropic Messages response / SSE
// ---------------------------------------------------------------------------

function mapFinishToStopReason(reason: unknown): string {
  if (reason === 'length' || reason === 'max_tokens') return 'max_tokens';
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  return 'end_turn';
}

function parseToolInput(raw: unknown): Json {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return {};
}

/** Converts a non-streaming OpenAI Chat Completion JSON into an Anthropic Message JSON. */
export function openAIResponseToAnthropic(json: unknown, model: string): Json {
  const root: Json = isRecord(json) ? json : {};
  const choice = Array.isArray(root.choices) && isRecord(root.choices[0]) ? root.choices[0] : {};
  const message = isRecord(choice.message) ? choice.message : {};
  const content: Json[] = [];

  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    content.push({ type: 'thinking', thinking: message.reasoning_content, signature: '' });
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    const text = message.content
      .map((p) => (isRecord(p) && p.type === 'text' && typeof p.text === 'string' ? p.text : ''))
      .join('');
    if (text) content.push({ type: 'text', text });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (!isRecord(tc)) continue;
      const fn = isRecord(tc.function) ? tc.function : {};
      content.push({
        type: 'tool_use',
        id: typeof tc.id === 'string' && tc.id ? tc.id : `toolu_${randomBytes(10).toString('hex')}`,
        name: typeof fn.name === 'string' ? fn.name : '',
        input: parseToolInput(fn.arguments),
      });
    }
  }

  const stopReason =
    content.some((b) => b.type === 'tool_use') && choice.finish_reason !== 'length'
      ? choice.finish_reason === 'stop' || !choice.finish_reason
        ? 'tool_use'
        : mapFinishToStopReason(choice.finish_reason)
      : mapFinishToStopReason(choice.finish_reason);

  const usage = extractOpenAIUsage(json);
  return {
    id: `msg_${randomBytes(12).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model,
    content: content.length > 0 ? content : [{ type: 'text', text: '' }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage ? Math.max(0, usage.prompt_tokens - (usage.cached_tokens ?? 0)) : 0,
      output_tokens: usage?.completion_tokens ?? 0,
      ...(usage?.cached_tokens !== undefined ? { cache_read_input_tokens: usage.cached_tokens } : {}),
      ...(usage?.cache_write_tokens !== undefined ? { cache_creation_input_tokens: usage.cache_write_tokens } : {}),
    },
  };
}

export interface OpenAIToAnthropicStreamState {
  /** Real usage reported by the upstream (null when upstream omitted usage; used for logs & TPS). */
  usage: Usage | null;
  finished: boolean;
}

/**
 * Converts an upstream OpenAI SSE byte stream into Anthropic Messages SSE event strings.
 * Always emits valid block lifecycle events and finishes with message_delta + message_stop.
 */
export async function* openAIStreamToAnthropic(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: OpenAIToAnthropicStreamState,
): AsyncGenerator<string> {
  const msgId = `msg_${randomBytes(12).toString('hex')}`;
  let messageStartSent = false;
  let nextBlockIndex = 0;
  let openBlock: { index: number; kind: 'text' | 'thinking' | 'tool' } | null = null;
  const toolBlockByOaiIndex = new Map<number, number>();
  let sawTool = false;
  let stopReason: string | null = null;
  let protoInput = 0;
  let protoOutput = 0;
  let cachedProto = 0;
  let hasCacheProto = false;
  let outputChars = 0;

  const startMessage = (): string[] => {
    if (messageStartSent) return [];
    messageStartSent = true;
    return [
      anthropicEvent('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: protoInput, output_tokens: 0 },
        },
      }),
      anthropicEvent('ping', { type: 'ping' }),
    ];
  };

  const closeOpenBlock = (): string[] => {
    if (!openBlock) return [];
    const out = [
      anthropicEvent('content_block_stop', {
        type: 'content_block_stop',
        index: openBlock.index,
      }),
    ];
    openBlock = null;
    return out;
  };

  const ensureBlock = (kind: 'text' | 'thinking'): string[] => {
    if (openBlock && openBlock.kind === kind) return [];
    const out = closeOpenBlock();
    const index = nextBlockIndex++;
    openBlock = { index, kind };
    const contentBlock =
      kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' };
    out.push(anthropicEvent('content_block_start', { type: 'content_block_start', index, content_block: contentBlock }));
    return out;
  };

  const finalize = (): string[] => {
    if (state.finished) return [];
    const out = [...closeOpenBlock()];
    const effectiveStop = stopReason ?? (sawTool ? 'tool_use' : 'end_turn');
    const outputTokens = protoOutput > 0 ? protoOutput : Math.max(1, Math.ceil(outputChars / 3));
    const usageObj: Json = { input_tokens: Math.max(0, protoInput - cachedProto), output_tokens: outputTokens };
    if (hasCacheProto) usageObj.cache_read_input_tokens = cachedProto;
    out.push(
      anthropicEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: effectiveStop, stop_sequence: null },
        usage: usageObj,
      }),
    );
    out.push(anthropicEvent('message_stop', { type: 'message_stop' }));
    state.finished = true;
    return out;
  };

  for await (const ev of parseSSE(stream)) {
    const raw = ev.data.trim();
    if (!raw) continue;
    if (raw === '[DONE]') {
      for (const line of [...startMessage(), ...finalize()]) yield line;
      return;
    }

    let chunk: Json;
    try {
      chunk = JSON.parse(raw) as Json;
    } catch {
      continue;
    }
    if (!isRecord(chunk)) continue;

    if (chunk.error && (!Array.isArray(chunk.choices) || chunk.choices.length === 0)) {
      const errObj = isRecord(chunk.error) ? chunk.error : {};
      const msg = typeof errObj.message === 'string' ? errObj.message : '上游流式返回错误';
      throw new Error(`上游流式错误：${msg}`);
    }

    if (isRecord(chunk.usage)) {
      const u = chunk.usage;
      const p = typeof u.prompt_tokens === 'number' ? Math.round(u.prompt_tokens) : 0;
      const c = typeof u.completion_tokens === 'number' ? Math.round(u.completion_tokens) : 0;
      if (p > 0) protoInput = p;
      if (c > 0 || u.completion_tokens === 0) protoOutput = c;
      const cachedVal = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? (u.prompt_tokens_details as Record<string, unknown>).cached_tokens : undefined;
      if (typeof cachedVal === 'number') { hasCacheProto = true; cachedProto = Math.round(cachedVal); }
      state.usage = extractOpenAIUsage(chunk) ?? { prompt_tokens: protoInput, completion_tokens: protoOutput, total_tokens: protoInput + protoOutput };
    }

    const choice = Array.isArray(chunk.choices) && isRecord(chunk.choices[0]) ? chunk.choices[0] : null;
    if (!choice) continue;

    const delta = isRecord(choice.delta) ? choice.delta : {};

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      for (const line of startMessage()) yield line;
      for (const line of ensureBlock('thinking')) yield line;
      if (openBlock) {
        outputChars += delta.reasoning_content.length;
        yield anthropicEvent('content_block_delta', {
          type: 'content_block_delta',
          index: openBlock.index,
          delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
        });
      }
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      for (const line of startMessage()) yield line;
      for (const line of ensureBlock('text')) yield line;
      if (openBlock) {
        outputChars += delta.content.length;
        yield anthropicEvent('content_block_delta', {
          type: 'content_block_delta',
          index: openBlock.index,
          delta: { type: 'text_delta', text: delta.content },
        });
      }
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      for (const line of startMessage()) yield line;
      const sortedCalls = delta.tool_calls
        .map((tc, i) => ({ tc: isRecord(tc) ? tc : {}, idx: isRecord(tc) && typeof tc.index === 'number' ? tc.index : i }))
        .sort((a, b) => a.idx - b.idx);
      for (const { tc, idx } of sortedCalls) {
        sawTool = true;
        let blockIdx = toolBlockByOaiIndex.get(idx);
        if (blockIdx === undefined) {
          for (const line of closeOpenBlock()) yield line;
          blockIdx = nextBlockIndex++;
          toolBlockByOaiIndex.set(idx, blockIdx);
          const fn = isRecord(tc.function) ? tc.function : {};
          const name = typeof fn.name === 'string' && fn.name ? fn.name : 'tool';
          yield anthropicEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIdx,
            content_block: {
              type: 'tool_use',
              id: typeof tc.id === 'string' && tc.id ? tc.id : `toolu_${randomBytes(10).toString('hex')}`,
              name,
              input: {},
            },
          });
        }
        openBlock = { index: blockIdx, kind: 'tool' };
        const fn = isRecord(tc.function) ? tc.function : {};
        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          yield anthropicEvent('content_block_delta', {
            type: 'content_block_delta',
            index: blockIdx,
            delta: { type: 'input_json_delta', partial_json: fn.arguments },
          });
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      stopReason = mapFinishToStopReason(choice.finish_reason);
      // Close current content block now, but defer message_delta until [DONE] so trailing usage chunk is captured.
      for (const line of startMessage()) yield line;
      for (const line of closeOpenBlock()) yield line;
    }
  }

  // Upstream ended without explicit [DONE].
  for (const line of [...startMessage(), ...finalize()]) yield line;
}

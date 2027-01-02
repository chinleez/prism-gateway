import { randomBytes } from 'node:crypto';
import { HttpError } from '../http.js';
import { parseSSE, sseData, type SseEvent, type Usage } from './sse.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function newChunkId(prefix: string): string {
  return `${prefix}${randomBytes(12).toString('hex')}`;
}

function textFromContent(content: unknown): string {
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

function userBlocks(content: unknown): unknown[] {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: unknown[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const imageUrl = part.image_url;
      const url = typeof imageUrl === 'string' ? imageUrl : isRecord(imageUrl) ? imageUrl.url : undefined;
      if (typeof url !== 'string' || url.length === 0) continue;
      const dataUri = /^data:([^;,]+);base64,(.+)$/s.exec(url);
      if (dataUri) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: dataUri[1], data: dataUri[2] },
        });
      } else {
        blocks.push({ type: 'image', source: { type: 'url', url } });
      }
    }
  }
  return blocks;
}

function assistantBlocks(content: unknown): unknown[] {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: unknown[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push({ type: 'text', text: part });
    } else if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
    }
  }
  return blocks;
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: unknown[];
}

export interface AnthropicRequestPayload {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  stream?: boolean;
  system?: string;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  tools?: unknown[];
  tool_choice?: Json;
  metadata?: Json;
  thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'disabled' };
}

/** Converts an OpenAI Chat Completions request into an Anthropic Messages request. */
export function openAIToAnthropic(body: Json, upstreamModel: string, stream: boolean): AnthropicRequestPayload {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new HttpError(400, 'messages 不能为空', 'invalid_request_error', { messages: '至少需要一条消息' });
  }
  if (typeof body.n === 'number' && body.n > 1) {
    throw new HttpError(400, 'Anthropic 线路暂不支持 n > 1', 'unsupported_parameter', { n: '仅支持 n = 1' });
  }

  const systemParts: string[] = [];
  const messages: AnthropicMessage[] = [];

  const pushMessage = (role: AnthropicMessage['role'], blocks: unknown[]): void => {
    if (blocks.length === 0) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const raw of body.messages) {
    if (!isRecord(raw)) {
      throw new HttpError(400, 'messages 中存在不合法的消息项', 'invalid_request_error');
    }
    const role = raw.role;
    if (role === 'system' || role === 'developer') {
      const text = textFromContent(raw.content);
      if (text.length > 0) systemParts.push(text);
      continue;
    }
    if (role === 'user') {
      pushMessage('user', userBlocks(raw.content));
      continue;
    }
    if (role === 'assistant') {
      const blocks = assistantBlocks(raw.content);
      if (Array.isArray(raw.tool_calls)) {
        for (const call of raw.tool_calls) {
          if (!isRecord(call) || !isRecord(call.function)) continue;
          const name = call.function.name;
          if (typeof name !== 'string' || name.length === 0) continue;
          const rawId = typeof call.id === 'string' && call.id.length > 0 ? call.id : '';
          const id = /^[A-Za-z0-9_-]+$/.test(rawId) ? rawId : `toolu_${randomBytes(12).toString('hex')}`;
          const args = call.function.arguments;
          let input: unknown = {};
          if (typeof args === 'string' && args.trim().length > 0) {
            try {
              input = JSON.parse(args);
            } catch {
              input = { _raw_arguments: args };
            }
          }
          blocks.push({ type: 'tool_use', id, name, input });
        }
      }
      pushMessage('assistant', blocks);
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const toolUseId = typeof raw.tool_call_id === 'string' && raw.tool_call_id.length > 0
        ? raw.tool_call_id
        : typeof raw.name === 'string'
          ? raw.name
          : 'unknown';
      const content = typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content ?? '');
      pushMessage('user', [{ type: 'tool_result', tool_use_id: toolUseId, content }]);
      continue;
    }
    throw new HttpError(400, `不支持的消息角色：${String(role)}`, 'invalid_request_error');
  }

  if (messages.length === 0) {
    throw new HttpError(400, 'messages 中没有可发送给 Anthropic 的内容', 'invalid_request_error');
  }

  const responseFormat = isRecord(body.response_format) ? body.response_format : null;
  if (responseFormat?.type === 'json_object') {
    systemParts.push('Respond with a single valid JSON object and nothing else.');
  } else if (responseFormat?.type === 'json_schema') {
    const schema = isRecord(responseFormat.json_schema) ? responseFormat.json_schema.schema : undefined;
    systemParts.push(
      `Respond with a single valid JSON value that conforms to this JSON schema and nothing else: ${JSON.stringify(schema ?? {})}`,
    );
  }

  const rawMax = body.max_completion_tokens ?? body.max_tokens;
  let maxTokens = 4096;
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1) {
    maxTokens = Math.min(100_000, Math.round(rawMax));
  }

  const payload: AnthropicRequestPayload = {
    model: upstreamModel,
    max_tokens: maxTokens,
    messages,
  };
  if (stream) payload.stream = true;
  if (systemParts.length > 0) payload.system = systemParts.join('\n\n');

  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) payload.temperature = body.temperature;
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) payload.top_p = body.top_p;

  if (typeof body.stop === 'string' && body.stop.length > 0) payload.stop_sequences = [body.stop];
  else if (Array.isArray(body.stop)) {
    const stops = body.stop.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (stops.length > 0) payload.stop_sequences = stops;
  }

  if (typeof body.user === 'string' && body.user.length > 0) payload.metadata = { user_id: body.user };

  let tools: unknown[] = [];
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isRecord(tool) || tool.type !== 'function' || !isRecord(tool.function)) continue;
      const fn = tool.function;
      if (typeof fn.name !== 'string' || fn.name.length === 0) continue;
      const converted: Json = {
        name: fn.name,
        input_schema: isRecord(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
      };
      if (typeof fn.description === 'string' && fn.description.length > 0) converted.description = fn.description;
      tools.push(converted);
    }
  }

  const choice = body.tool_choice;
  const disableTools = choice === 'none';
  if (tools.length > 0 && !disableTools) {
    payload.tools = tools;
    if (choice === 'auto') payload.tool_choice = { type: 'auto' };
    else if (choice === 'required') payload.tool_choice = { type: 'any' };
    else if (isRecord(choice) && choice.type === 'function' && isRecord(choice.function) && typeof choice.function.name === 'string') {
      payload.tool_choice = { type: 'tool', name: choice.function.name };
    }
  }

  applyReasoningEffortToAnthropic(body, payload);
  return payload;
}

const ANTHROPIC_EFFORT_TABLE: Record<string, { budget: number; minMaxTokens: number }> = {
  minimal: { budget: 1024, minMaxTokens: 2048 },
  low: { budget: 2048, minMaxTokens: 4096 },
  medium: { budget: 4096, minMaxTokens: 8192 },
  high: { budget: 8192, minMaxTokens: 16384 },
  xhigh: { budget: 16384, minMaxTokens: 32768 },
};

/** Maps OpenAI reasoning_effort / reasoning.effort (or explicit budget) onto Anthropic thinking blocks safely. */
function applyReasoningEffortToAnthropic(body: Json, payload: AnthropicRequestPayload): void {
  const reasoningObj = isRecord(body.reasoning) ? body.reasoning : undefined;
  const effortRaw = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : typeof reasoningObj?.effort === 'string' ? reasoningObj.effort : '';
  const effort = effortRaw.trim().toLowerCase();

  const explicitBudgetRaw = reasoningObj?.budget_tokens ?? reasoningObj?.max_tokens ?? (typeof body.thinking_budget === 'number' ? body.thinking_budget : undefined);
  const explicitBudget = typeof explicitBudgetRaw === 'number' && Number.isFinite(explicitBudgetRaw) && explicitBudgetRaw > 0 ? explicitBudgetRaw : null;

  if (explicitBudget === null && !effort) return; // nothing requested: leave payload unchanged
  if (effort === 'none' && explicitBudget === null) {
    payload.thinking = { type: 'disabled' };
    return;
  }
  if (effort && !(effort in ANTHROPIC_EFFORT_TABLE) && explicitBudget === null) return; // unknown effort: leave unchanged

  const entry = ANTHROPIC_EFFORT_TABLE[effort];
  const maxExplicitlyProvided =
    (typeof body.max_completion_tokens === 'number' && Number.isFinite(body.max_completion_tokens) && body.max_completion_tokens >= 1) ||
    (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens >= 1);

  let budget = explicitBudget !== null
    ? Math.max(1024, Math.round(explicitBudget / 1024) * 1024)
    : entry.budget;
  let maxTokens = maxExplicitlyProvided ? payload.max_tokens : entry ? entry.minMaxTokens : payload.max_tokens;

  // Anthropic constraints: budget_tokens >= 1024 and max_tokens > budget_tokens.
  maxTokens = Math.min(128_000, Math.max(maxTokens, budget + 2048));
  if (maxTokens <= budget) budget = Math.max(1024, maxTokens - 1024);

  payload.max_tokens = maxTokens;
  payload.thinking = { type: 'enabled', budget_tokens: budget };
  // Anthropic rejects temperature != 1 and non-default top_p when thinking is enabled.
  delete payload.temperature;
  delete payload.top_p;
}

export function mapStopReason(reason: unknown): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
  switch (reason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
    default:
      return 'stop';
  }
}

function usageFromAnthropic(usage: unknown, previous?: Usage): Usage {
  const u = isRecord(usage) ? usage : {};
  const count = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

  const input = count(u.input_tokens);
  const output = count(u.output_tokens);
  const cacheReadRaw = count(u.cache_read_input_tokens);
  const cacheCreateRaw = count(u.cache_creation_input_tokens);
  const cacheCreate = cacheCreateRaw ?? 0;
  const cacheRead = cacheReadRaw ?? 0;

  const prompt = input !== null ? input + cacheCreate + cacheRead : previous?.prompt_tokens ?? 0;
  const completion = output !== null ? output : previous?.completion_tokens ?? 0;
  const result: Usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };

  // Only attach cache fields when upstream reported cache usage (or earlier stream event had it).
  if (cacheReadRaw !== null || cacheCreateRaw !== null || previous?.cached_tokens !== undefined) {
    result.cached_tokens = cacheReadRaw !== null || cacheCreateRaw !== null ? cacheRead : previous?.cached_tokens ?? 0;
    result.cache_write_tokens =
      cacheReadRaw !== null || cacheCreateRaw !== null
        ? cacheCreate
        : previous?.cache_write_tokens ?? 0;
  }
  return result;
}

/** Converts internal Usage to client-facing OpenAI usage (keeps standard prompt_tokens_details when cached known). */
export function toOpenAIUsage(u: Usage | null): Record<string, unknown> | null {
  if (!u) return null;
  const base: Record<string, unknown> = {
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    total_tokens: u.total_tokens,
  };
  if (u.cached_tokens !== undefined) {
    base.prompt_tokens_details = { cached_tokens: u.cached_tokens, ...(u.cache_write_tokens !== undefined ? { cache_write_tokens: u.cache_write_tokens } : {}) };
  }
  return base;
}

/** Converts a non-streaming Anthropic Messages response into an OpenAI Chat Completion. */
export function anthropicResponseToOpenAI(resp: unknown, fallbackModel: string): Json {
  if (!isRecord(resp) || !Array.isArray(resp.content)) {
    throw new Error('Anthropic 响应格式不正确（缺少 content）');
  }
  let text = '';
  const toolCalls: Json[] = [];
  resp.content.forEach((rawBlock, index) => {
    if (!isRecord(rawBlock)) return;
    if (rawBlock.type === 'text' && typeof rawBlock.text === 'string') {
      text += rawBlock.text;
    } else if (rawBlock.type === 'tool_use') {
      const id = typeof rawBlock.id === 'string' && rawBlock.id.length > 0 ? rawBlock.id : `call_${index}`;
      const name = typeof rawBlock.name === 'string' ? rawBlock.name : '';
      toolCalls.push({
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(rawBlock.input ?? {}) },
      });
    }
  });

  const message: Json = {
    role: 'assistant',
    content: toolCalls.length > 0 && text.length === 0 ? null : text,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: typeof resp.id === 'string' ? resp.id : newChunkId('chatcmpl-'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: typeof resp.model === 'string' && resp.model.length > 0 ? resp.model : fallbackModel,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: mapStopReason(resp.stop_reason),
      },
    ],
    usage: toOpenAIUsage(usageFromAnthropic(resp.usage)),
  };
}

export interface AnthropicStreamState {
  id: string;
  model: string;
  created: number;
  includeUsage: boolean;
  finished: boolean;
  stopReason: string | null;
  usage: Usage;
}

export function createAnthropicStreamState(model: string, includeUsage: boolean): AnthropicStreamState {
  return {
    id: newChunkId('chatcmpl-'),
    model,
    created: Math.floor(Date.now() / 1000),
    includeUsage,
    finished: false,
    stopReason: null,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/**
 * Transforms Anthropic Messages SSE events into OpenAI Chat Completions chunk events.
 * `state` is mutated with usage and id information so the caller can log after streaming.
 */
export async function* anthropicStreamToOpenAI(
  stream: ReadableStream<Uint8Array>,
  state: AnthropicStreamState,
): AsyncGenerator<string> {
  const chunk = (delta: Json, finishReason: string | null = null): Json => ({
    id: state.id,
    object: 'chat.completion.chunk',
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  });

  const events: AsyncGenerator<SseEvent> = parseSSE(stream);
  const toolIndexByBlock = new Map<number, number>();
  let nextToolIndex = 0;
  let roleSent = false;

  for await (const ev of events) {
    let data: Json;
    try {
      data = ev.data ? (JSON.parse(ev.data) as Json) : {};
    } catch {
      continue;
    }
    if (!isRecord(data)) continue;
    const type = ev.event ?? (typeof data.type === 'string' ? data.type : null);

    if (type === 'message_start') {
      const message = isRecord(data.message) ? data.message : {};
      if (typeof message.id === 'string' && message.id.length > 0) state.id = message.id;
      if (typeof message.model === 'string' && message.model.length > 0) state.model = message.model;
      state.usage = usageFromAnthropic(message.usage, state.usage);
      if (!roleSent) {
        roleSent = true;
        yield sseData(chunk({ role: 'assistant', content: '' }));
      }
    } else if (type === 'content_block_start') {
      if (!roleSent) {
        roleSent = true;
        yield sseData(chunk({ role: 'assistant', content: '' }));
      }
      const index = typeof data.index === 'number' ? data.index : 0;
      const block = isRecord(data.content_block) ? data.content_block : {};
      if (block.type === 'tool_use') {
        const toolIndex = nextToolIndex;
        nextToolIndex += 1;
        toolIndexByBlock.set(index, toolIndex);
        yield sseData(
          chunk({
            tool_calls: [
              {
                index: toolIndex,
                id: typeof block.id === 'string' ? block.id : `call_${toolIndex}`,
                type: 'function',
                function: { name: typeof block.name === 'string' ? block.name : '', arguments: '' },
              },
            ],
          }),
        );
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        yield sseData(chunk({ content: block.text }));
      }
    } else if (type === 'content_block_delta') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const delta = isRecord(data.delta) ? data.delta : {};
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        yield sseData(chunk({ content: delta.text }));
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const toolIndex = toolIndexByBlock.get(index);
        if (toolIndex !== undefined && delta.partial_json.length > 0) {
          yield sseData(chunk({ tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }] }));
        }
      }
    } else if (type === 'message_delta') {
      const delta = isRecord(data.delta) ? data.delta : {};
      if (typeof delta.stop_reason === 'string') state.stopReason = delta.stop_reason;
      state.usage = usageFromAnthropic(data.usage, state.usage);
    } else if (type === 'message_stop') {
      if (!roleSent) {
        roleSent = true;
        yield sseData(chunk({ role: 'assistant', content: '' }));
      }
      yield sseData(chunk({}, mapStopReason(state.stopReason)));
      if (state.includeUsage) {
        yield sseData({
          id: state.id,
          object: 'chat.completion.chunk',
          created: state.created,
          model: state.model,
          choices: [],
          usage: toOpenAIUsage(state.usage),
        });
      }
      yield sseData('[DONE]');
      state.finished = true;
      return;
    } else if (type === 'error') {
      const err = isRecord(data.error) ? data.error : {};
      const message = typeof err.message === 'string' ? err.message : '未知错误';
      throw new Error(`Anthropic 流式错误：${message}`);
    }
  }

  if (!state.finished) {
    throw new Error('Anthropic 流式响应意外中断（未收到 message_stop）');
  }
}

import { randomBytes } from 'node:crypto';
import { extractOpenAIUsage, parseSSE, type Usage } from './sse.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textParts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (isRecord(part) && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('');
}

export interface ResponsesBridgeContext {
  customToolNames: Set<string>;
}

// ---------------------------------------------------------------------------
// Native Responses usage tracker (for passthrough of OpenAI /responses SSE)
// ---------------------------------------------------------------------------

export function extractResponsesUsageFromResponse(resp: unknown): Usage | null {
  if (!isRecord(resp) || !isRecord(resp.usage)) return null;
  const u = resp.usage;
  const input = typeof u.input_tokens === 'number' ? Math.round(u.input_tokens) : 0;
  const output = typeof u.output_tokens === 'number' ? Math.round(u.output_tokens) : 0;
  if (input === 0 && output === 0 && u.input_tokens === undefined) return null;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

export function createResponsesStreamTracker(): {
  push: (chunk: Uint8Array) => void;
  usage: () => Usage | null;
  failed: () => string | null;
} {
  const decoder = new TextDecoder();
  let buffer = '';
  let usage: Usage | null = null;
  let failed: string | null = null;

  const line = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const json = JSON.parse(raw) as Json;
      if (json.type === 'response.completed' || json.type === 'response.incomplete') {
        const u = extractResponsesUsageFromResponse(json.response);
        if (u) usage = u;
      } else if (json.type === 'response.failed') {
        const resp = isRecord(json.response) ? json.response : {};
        const err = isRecord(resp.error) ? resp.error : {};
        failed = typeof err.message === 'string' ? err.message : '上游返回 response.failed';
      } else if (json.type === 'error') {
        failed = typeof json.message === 'string' ? json.message : '上游流式返回错误';
      }
    } catch {
      // keep-alives or non-JSON
    }
  };

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const l of lines) line(l);
    },
    usage() {
      if (buffer) line(buffer);
      return usage;
    },
    failed() {
      return failed;
    },
  };
}

// ---------------------------------------------------------------------------
// Responses request -> OpenAI Chat Completions body (bridge)
// ---------------------------------------------------------------------------

export function responsesToChatRequest(body: Json, upstreamModel: string, stream: boolean): ResponsesBridgeContext & { chatBody: Json } {
  const customToolNames = new Set<string>();
  const outMessages: Json[] = [];

  const pushToolCall = (callId: string, name: string, argumentsJson: string) => {
    const tc = { id: callId, type: 'function', function: { name, arguments: argumentsJson || '{}' } };
    const last = outMessages[outMessages.length - 1];
    if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) {
      last.tool_calls.push(tc);
    } else {
      outMessages.push({ role: 'assistant', content: null, tool_calls: [tc] });
    }
  };

  const pushContentMessage = (role: 'system' | 'user' | 'assistant', content: unknown) => {
    if (typeof content === 'string') {
      if (content) outMessages.push({ role, content });
      return;
    }
    if (!Array.isArray(content)) return;
    const parts: Json[] = [];
    for (const p of content) {
      if (typeof p === 'string') {
        parts.push({ type: 'text', text: p });
      } else if (isRecord(p)) {
        if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') {
          parts.push({ type: 'text', text: p.text });
        } else if (p.type === 'input_image' || p.type === 'image_url') {
          const url = typeof p.image_url === 'string' ? p.image_url : isRecord(p.image_url) && typeof p.image_url.url === 'string' ? p.image_url.url : typeof p.url === 'string' ? p.url : null;
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        } else if (p.type === 'input_file' && typeof p.file_data === 'string') {
          parts.push({ type: 'file', file: { filename: typeof p.filename === 'string' ? p.filename : 'file.pdf', file_data: p.file_data } });
        }
      }
    }
    if (parts.length === 0) return;
    const hasNonText = parts.some((part) => part.type !== 'text');
    if (!hasNonText) {
      const text = parts.map((part) => part.text).join('');
      if (text) outMessages.push({ role, content: text });
    } else {
      outMessages.push({ role, content: parts });
    }
  };

  if (body.instructions !== undefined) {
    const sys = textParts(body.instructions).trim();
    if (sys) outMessages.push({ role: 'system', content: sys });
  }

  if (typeof body.input === 'string') {
    if (body.input) outMessages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const raw of body.input) {
      if (typeof raw === 'string') {
        outMessages.push({ role: 'user', content: raw });
        continue;
      }
      if (!isRecord(raw)) continue;
      const type = raw.type;
      if (type === 'function_call') {
        const name = typeof raw.name === 'string' ? raw.name : '';
        pushToolCall(
          typeof raw.call_id === 'string' && raw.call_id ? raw.call_id : String(raw.id ?? `call_${randomBytes(6).toString('hex')}`),
          name,
          typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments ?? {}),
        );
      } else if (type === 'function_call_output') {
        outMessages.push({
          role: 'tool',
          tool_call_id: typeof raw.call_id === 'string' ? raw.call_id : '',
          content: textParts(raw.output),
        });
      } else if (type === 'custom_tool_call') {
        const name = typeof raw.name === 'string' ? raw.name : '';
        customToolNames.add(name);
        pushToolCall(
          typeof raw.call_id === 'string' && raw.call_id ? raw.call_id : `call_${randomBytes(6).toString('hex')}`,
          name,
          JSON.stringify({ input: raw.input ?? '' }),
        );
      } else if (type === 'custom_tool_call_output') {
        outMessages.push({
          role: 'tool',
          tool_call_id: typeof raw.call_id === 'string' ? raw.call_id : '',
          content: typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output ?? ''),
        });
      } else if (type === 'reasoning' || type === 'item_reference') {
        continue;
      } else if (!type || type === 'message') {
        const r = raw.role === 'system' || raw.role === 'developer' ? 'system' : raw.role === 'assistant' ? 'assistant' : 'user';
        pushContentMessage(r, raw.content);
      }
    }
  }

  if (outMessages.length === 0) throw new Error('input 不能为空');

  const chatBody: Json = { model: upstreamModel, messages: outMessages, stream };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const chatTools: Json[] = [];
    for (const t of body.tools) {
      if (!isRecord(t)) continue;
      if (t.type === 'function') {
        const name = typeof t.name === 'string' ? t.name : isRecord(t.function) && typeof t.function.name === 'string' ? t.function.name : '';
        if (!name) continue;
        const desc = typeof t.description === 'string' ? t.description : '';
        const params = isRecord(t.parameters) ? t.parameters : { type: 'object', properties: {} };
        chatTools.push({ type: 'function', function: { name, description: desc, parameters: params } });
      } else if (t.type === 'custom' && typeof t.name === 'string') {
        customToolNames.add(t.name);
        chatTools.push({
          type: 'function',
          function: {
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
          },
        });
      }
      // Hosted tools (web_search etc.) are omitted on the chat-bridge path.
    }
    if (chatTools.length > 0) chatBody.tools = chatTools;
  }

  if (typeof body.tool_choice === 'string') {
    chatBody.tool_choice = body.tool_choice;
  } else if (isRecord(body.tool_choice) && body.tool_choice.type === 'function') {
    const name =
      typeof body.tool_choice.name === 'string'
        ? body.tool_choice.name
        : isRecord(body.tool_choice.function) && typeof body.tool_choice.function.name === 'string'
          ? body.tool_choice.function.name
          : '';
    if (name) chatBody.tool_choice = { type: 'function', function: { name } };
  }

  if (typeof body.max_output_tokens === 'number' && body.max_output_tokens >= 1) {
    chatBody.max_tokens = Math.floor(body.max_output_tokens);
  }
  if (typeof body.temperature === 'number') chatBody.temperature = body.temperature;
  if (typeof body.top_p === 'number') chatBody.top_p = body.top_p;
  if (typeof body.parallel_tool_calls === 'boolean') chatBody.parallel_tool_calls = body.parallel_tool_calls;
  if (isRecord(body.reasoning) && typeof body.reasoning.effort === 'string' && body.reasoning.effort !== 'none') {
    chatBody.reasoning_effort = body.reasoning.effort;
  }
  if (isRecord(body.text) && isRecord(body.text.format)) {
    const f = body.text.format;
    if (f.type === 'json_object') chatBody.response_format = { type: 'json_object' };
    else if (f.type === 'json_schema' && isRecord(f.schema)) {
      chatBody.response_format = {
        type: 'json_schema',
        json_schema: { name: typeof f.name === 'string' ? f.name : 'response', schema: f.schema, strict: f.strict === true },
      };
    }
  }
  if (stream) chatBody.stream_options = { include_usage: true };

  return { customToolNames, chatBody };
}

// ---------------------------------------------------------------------------
// Chat JSON -> Responses JSON
// ---------------------------------------------------------------------------

function buildResponsesUsage(chatUsage: unknown): Json | null {
  if (!isRecord(chatUsage)) return null;
  const input = typeof chatUsage.prompt_tokens === 'number' ? chatUsage.prompt_tokens : 0;
  const output = typeof chatUsage.completion_tokens === 'number' ? chatUsage.completion_tokens : 0;
  const detailsIn = isRecord(chatUsage.prompt_tokens_details) ? chatUsage.prompt_tokens_details : {};
  const detailsOut = isRecord(chatUsage.completion_tokens_details) ? chatUsage.completion_tokens_details : {};
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: typeof chatUsage.total_tokens === 'number' ? chatUsage.total_tokens : input + output,
    input_tokens_details: { cached_tokens: typeof detailsIn.cached_tokens === 'number' ? detailsIn.cached_tokens : 0 },
    output_tokens_details: { reasoning_tokens: typeof detailsOut.reasoning_tokens === 'number' ? detailsOut.reasoning_tokens : 0 },
  };
}

function extractChatUsageForLog(chatUsage: unknown): Usage | null {
  return extractOpenAIUsage({ usage: chatUsage });
}

export function chatToResponsesObject(chatJson: unknown, model: string, ctx: ResponsesBridgeContext): Json {
  const root = isRecord(chatJson) ? chatJson : {};
  const choice = Array.isArray(root.choices) && isRecord(root.choices[0]) ? root.choices[0] : {};
  const message = isRecord(choice.message) ? choice.message : {};
  const output: Json[] = [];

  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    output.push({
      type: 'reasoning',
      id: `rs_${randomBytes(10).toString('hex')}`,
      summary: [{ type: 'summary_text', text: message.reasoning_content }],
    });
  }

  const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? textParts(message.content) : '';
  if (text) {
    output.push({
      type: 'message',
      id: `msg_${randomBytes(10).toString('hex')}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      if (!isRecord(raw)) continue;
      const fn = isRecord(raw.function) ? raw.function : {};
      const name = typeof fn.name === 'string' ? fn.name : '';
      const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      const callId = typeof raw.id === 'string' && raw.id ? raw.id : `call_${randomBytes(8).toString('hex')}`;
      if (ctx.customToolNames.has(name)) {
        let inputVal = args;
        try {
          const parsed = JSON.parse(args) as unknown;
          if (isRecord(parsed) && 'input' in parsed) inputVal = String(parsed.input);
        } catch {
          // keep raw arguments string
        }
        output.push({ type: 'custom_tool_call', id: `ctc_${randomBytes(8).toString('hex')}`, call_id: callId, name, input: inputVal, status: 'completed' });
      } else {
        output.push({ type: 'function_call', id: `fc_${randomBytes(8).toString('hex')}`, call_id: callId, name, arguments: args || '{}', status: 'completed' });
      }
    }
  }

  const incomplete = choice.finish_reason === 'length' || choice.finish_reason === 'content_filter';
  return {
    id: `resp_${randomBytes(12).toString('hex')}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: incomplete ? { reason: choice.finish_reason === 'length' ? 'max_output_tokens' : 'content_filter' } : null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    store: false,
    usage: buildResponsesUsage(root.usage),
  };
}

// ---------------------------------------------------------------------------
// Stream of OpenAI chat chunk objects -> Responses SSE event strings
// ---------------------------------------------------------------------------

export interface ResponsesStreamState {
  usage: Usage | null;
}

export async function* chatChunksToResponsesSse(
  chunks: AsyncIterable<unknown>,
  model: string,
  ctx: ResponsesBridgeContext,
  state: ResponsesStreamState,
): AsyncGenerator<string> {
  const respId = `resp_${randomBytes(12).toString('hex')}`;
  const createdAt = Math.floor(Date.now() / 1000);
  let seq = 0;
  const ev = (type: string, fields: Json): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...fields, sequence_number: seq++ })}\n\n`;

  let nextOutputIndex = 0;
  const seqOutput: Array<{ outputIndex: number; item: Json }> = [];
  let openMsg: { itemId: string; text: string; outputIndex: number } | null = null;
  const tools = new Map<number, { itemId: string; callId: string; name: string; args: string; outputIndex: number }>();
  let usageObj: Json | null = null;
  let finishReason: string | null = null;

  const baseResponse = (status: string): Json => ({
    id: respId,
    object: 'response',
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    model,
    output: [...seqOutput].sort((a, b) => a.outputIndex - b.outputIndex).map((x) => x.item),
    parallel_tool_calls: true,
    store: false,
    usage: usageObj,
  });

  const closeMessage = (): string[] => {
    if (!openMsg) return [];
    const { itemId, text, outputIndex } = openMsg;
    openMsg = null;
    const item = {
      type: 'message',
      id: itemId,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    };
    seqOutput.push({ outputIndex, item });
    return [
      ev('response.output_text.done', { item_id: itemId, output_index: outputIndex, content_index: 0, text, logprobs: [] }),
      ev('response.content_part.done', {
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
      }),
      ev('response.output_item.done', { output_index: outputIndex, item }),
    ];
  };

  yield ev('response.created', { response: baseResponse('in_progress') });
  yield ev('response.in_progress', { response: baseResponse('in_progress') });

  for await (const rawChunk of chunks) {
    if (!isRecord(rawChunk)) continue;
    if (rawChunk.error) {
      const errObj = isRecord(rawChunk.error) ? rawChunk.error : {};
      const msg = typeof errObj.message === 'string' ? errObj.message : '上游流式错误';
      throw new Error(msg);
    }
    if (isRecord(rawChunk.usage)) {
      const cUsage = extractChatUsageForLog(rawChunk.usage);
      if (cUsage) state.usage = cUsage;
      usageObj = buildResponsesUsage(rawChunk.usage);
    }

    const choice = Array.isArray(rawChunk.choices) && isRecord(rawChunk.choices[0]) ? rawChunk.choices[0] : null;
    if (!choice) continue;
    const delta = isRecord(choice.delta) ? choice.delta : {};

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (openMsg === null) {
        const outputIndex = nextOutputIndex++;
        const itemId = `msg_${randomBytes(10).toString('hex')}`;
        openMsg = { itemId, text: '', outputIndex };
        yield ev('response.output_item.added', {
          output_index: outputIndex,
          item: { type: 'message', id: itemId, status: 'in_progress', role: 'assistant', content: [] },
        });
        yield ev('response.content_part.added', {
          item_id: itemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        });
      }
      openMsg.text += delta.content;
      yield ev('response.output_text.delta', {
        item_id: openMsg.itemId,
        output_index: openMsg.outputIndex,
        content_index: 0,
        delta: delta.content,
        logprobs: [],
      });
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      for (const [i, rawTc] of delta.tool_calls.entries()) {
        const tc = isRecord(rawTc) ? rawTc : {};
        const oi = typeof tc.index === 'number' ? tc.index : i;
        const fn = isRecord(tc.function) ? tc.function : {};
        let entry = tools.get(oi);
        if (!entry) {
          // Close any open message before tool items so output ordering stays tidy.
          for (const line of closeMessage()) yield line;
          const outputIndex = nextOutputIndex++;
          const itemId = `fc_${randomBytes(10).toString('hex')}`;
          const name = typeof fn.name === 'string' ? fn.name : '';
          const callId = typeof tc.id === 'string' && tc.id ? tc.id : `call_${randomBytes(8).toString('hex')}`;
          entry = { itemId, callId, name, args: '', outputIndex };
          tools.set(oi, entry);
          const isCustom = ctx.customToolNames.has(name);
          yield ev('response.output_item.added', {
            output_index: outputIndex,
            item: isCustom
              ? { type: 'custom_tool_call', id: itemId, call_id: callId, name, input: '', status: 'in_progress' }
              : { type: 'function_call', id: itemId, call_id: callId, name, arguments: '', status: 'in_progress' },
          });
        }
        if (typeof fn.name === 'string' && fn.name && !entry.name) entry.name = fn.name;
        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          entry.args += fn.arguments;
          const isCustom = ctx.customToolNames.has(entry.name);
          yield isCustom
            ? ev('response.custom_tool_call_input.delta', {
                item_id: entry.itemId,
                output_index: entry.outputIndex,
                delta: fn.arguments,
              })
            : ev('response.function_call_arguments.delta', {
                item_id: entry.itemId,
                output_index: entry.outputIndex,
                delta: fn.arguments,
              });
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }
  }

  // Close all open items before response.completed.
  for (const line of closeMessage()) yield line;
  for (const entry of tools.values()) {
    const isCustom = ctx.customToolNames.has(entry.name);
    const item = isCustom
      ? { type: 'custom_tool_call', id: entry.itemId, call_id: entry.callId, name: entry.name, input: entry.args, status: 'completed' }
      : { type: 'function_call', id: entry.itemId, call_id: entry.callId, name: entry.name, arguments: entry.args || '{}', status: 'completed' };
    seqOutput.push({ outputIndex: entry.outputIndex, item });
    if (isCustom) {
      yield ev('response.custom_tool_call_input.done', { item_id: entry.itemId, output_index: entry.outputIndex, input: entry.args });
    } else {
      yield ev('response.function_call_arguments.done', {
        item_id: entry.itemId,
        output_index: entry.outputIndex,
        arguments: entry.args || '{}',
      });
    }
    yield ev('response.output_item.done', { output_index: entry.outputIndex, item });
  }

  const incomplete = finishReason === 'length' || finishReason === 'content_filter';
  if (incomplete) {
    yield ev('response.incomplete', { response: baseResponse('incomplete') });
  } else {
    yield ev('response.completed', { response: baseResponse('completed') });
  }
}

/** Adapts a byte SSE stream into an AsyncIterable of parsed chat chunk JSON objects. */
export async function* openAIChatChunksFromSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  for await (const ev of parseSSE(stream)) {
    const raw = ev.data.trim();
    if (!raw || raw === '[DONE]') return;
    try {
      yield JSON.parse(raw) as Json;
    } catch {
      // ignore non-JSON keepalives
    }
  }
}

export { extractChatUsageForLog };

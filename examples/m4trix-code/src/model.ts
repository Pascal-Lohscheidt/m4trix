import type {
  ChatModel,
  ModelFinishReason,
  ModelMessage,
  ModelRequest,
  ModelToolCall,
  UsageReport,
} from '@m4trix/core';

const OPENAI_URL = 'https://api.openai.com/v1';

export type OpenAIModelOptions = {
  model: string;
  /** Where the API is, up to and including `/v1`. Default: OpenAI. */
  baseUrl?: string;
  /** Servers on your own machine often want none. */
  apiKey?: string;
};

/**
 * A model behind OpenAI's Chat Completions API, which many other providers and local servers speak
 * as well. For another API, write another `ChatModel`: nothing else in this program knows the
 * difference.
 */
export function openAIModel({
  model,
  baseUrl = OPENAI_URL,
  apiKey,
}: OpenAIModelOptions): ChatModel {
  return {
    id: model,
    async *stream(request, { signal } = {}) {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(bodyOf(model, request)),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok || !response.body) throw await errorOf(response);

      const calls: PartialCall[] = [];
      let finishReason: string | undefined;
      let usage: UsageReport | undefined;
      for await (const data of dataLines(response.body)) {
        const chunk = JSON.parse(data) as Chunk;
        // Once the answer has begun, this is the only way for the server to say that it failed.
        if (chunk.error) throw Object.assign(new Error(chunk.error.message), chunk.error);
        if (chunk.usage) usage = usageOf(chunk.usage);

        const [{ delta, finish_reason } = {} as Choice] = chunk.choices ?? [];
        // OpenAI keeps the reasoning to itself here; others send it under one of these names.
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (reasoning) yield { type: 'reasoning-delta', text: reasoning };
        const text = delta?.content ?? delta?.refusal;
        if (text) yield { type: 'text-delta', text };
        for (const { index = 0, id, function: part } of delta?.tool_calls ?? []) {
          calls[index] ??= { id: `call_${index}`, name: '', arguments: '' };
          const call = calls[index];
          if (id) call.id = id;
          call.name += part?.name ?? '';
          call.arguments += part?.arguments ?? '';
        }
        finishReason = finish_reason ?? finishReason;
      }
      // The connection closed too early. Without a `finish`, core knows that and asks again.
      if (finishReason === undefined) return;
      for (const call of calls.filter(Boolean)) yield toolCallOf(call);
      yield { type: 'finish', finishReason: FINISH_REASONS[finishReason] ?? 'other', usage };
    },
  };
}

// What is sent -------------------------------------------------------------------------------------

function bodyOf(model: string, request: ModelRequest): object {
  const { system, messages, tools = [], toolChoice = 'auto' } = request;
  return {
    model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages.flatMap(sent)],
    // An empty list of tools is refused.
    ...(tools.length > 0 && {
      tools: tools.map((tool) => ({ type: 'function', function: tool })),
      tool_choice:
        typeof toolChoice === 'string'
          ? toolChoice
          : { type: 'function', function: { name: toolChoice.toolName } },
    }),
    temperature: request.temperature,
    max_completion_tokens: request.maxOutputTokens,
    ...(request.providerOptions?.openai as object | undefined),
    stream: true,
    stream_options: { include_usage: true },
  };
}

function sent(message: ModelMessage): object[] {
  if (message.role === 'tool') {
    return message.content.map(({ toolCallId, output, isError }) => {
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      return {
        role: 'tool',
        tool_call_id: toolCallId,
        content: isError ? `Error: ${text}` : text,
      };
    });
  }
  const parts =
    typeof message.content === 'string'
      ? [{ type: 'text' as const, text: message.content }]
      : message.content;
  const file = parts.find((part) => part.type === 'file');
  if (file) throw new Error(`This model only takes text, not a file (${file.mediaType}).`);
  // The API does not take reasoning back.
  const texts = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));
  if (message.role === 'user') return [{ role: 'user', content: texts.join('\n\n') }];

  const calls = parts.flatMap((part) => (part.type === 'tool-call' ? [part] : []));
  return [
    {
      role: 'assistant',
      content: texts.join('') || null,
      ...(calls.length > 0 && {
        tool_calls: calls.map(({ toolCallId, toolName, input = {} }) => ({
          id: toolCallId,
          type: 'function',
          function: { name: toolName, arguments: JSON.stringify(input) },
        })),
      }),
    },
  ];
}

// What comes back ----------------------------------------------------------------------------------

type PartialCall = { id: string; name: string; arguments: string };

type Choice = {
  delta?: {
    content?: string | null;
    refusal?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{ index?: number; id?: string; function?: Partial<PartialCall> }>;
  };
  finish_reason?: string | null;
};

type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
};

type Chunk = {
  choices?: Choice[];
  usage?: Usage | null;
  error?: { message: string; type?: string; code?: string | number };
};

const FINISH_REASONS: Record<string, ModelFinishReason> = {
  stop: 'stop',
  length: 'length',
  tool_calls: 'tool-calls',
  content_filter: 'content-filter',
};

/** The `data:` lines of a stream of server-sent events, up to the one that ends it. */
async function* dataLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const bytes of body) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice('data:'.length).trim() : '';
      if (data === '[DONE]') return;
      if (data) yield data;
    }
  }
}

function toolCallOf({ id, name, arguments: json }: PartialCall): ModelToolCall {
  const call = { type: 'tool-call' as const, toolCallId: id, toolName: name };
  try {
    return { ...call, input: JSON.parse(json || '{}') };
  } catch {
    return { ...call, invalidInput: json };
  }
}

const usageOf = ({ prompt_tokens, completion_tokens, prompt_tokens_details }: Usage) => ({
  inputTokens: prompt_tokens,
  outputTokens: completion_tokens,
  cacheReadTokens: prompt_tokens_details?.cached_tokens ?? 0,
});

/** With `status` and `headers`, `withRetry` knows whether to try again, and after how long. */
async function errorOf(response: Response): Promise<Error> {
  const { status, headers } = response;
  const body = await response.text();
  let message = body.slice(0, 500);
  try {
    message = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? message;
  } catch {
    // Not JSON: a proxy or a gateway answered.
  }
  return Object.assign(new Error(`The model API answered ${status}: ${message}`), {
    status,
    headers,
  });
}

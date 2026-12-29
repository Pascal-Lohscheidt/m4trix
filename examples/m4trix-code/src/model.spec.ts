// @vitest-environment node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { completeModel, isRetryableError, type ModelRequest, withRetry } from '@m4trix/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { openAIModel } from './model.js';

type Answer = (response: ServerResponse, request: IncomingMessage) => void;

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
  }
});

/** A server that gives these answers one after the other, and a model that talks to it. */
async function serve(...answers: Answer[]) {
  const requests: Array<{ url?: string; key?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const text of request.setEncoding('utf8')) body += text;
    const { url, headers } = request;
    requests.push({ url, key: headers.authorization, body: JSON.parse(body) });
    answers[requests.length - 1]?.(response, request);
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  return { model: openAIModel({ model: 'some-model', baseUrl, apiKey: 'a-key' }), requests };
}

const send = (response: ServerResponse, ...chunks: unknown[]) => {
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
};
const streams =
  (...chunks: unknown[]): Answer =>
  (response) => {
    send(response, ...chunks);
    response.end('data: [DONE]\n\n');
  };
const delta = (content: object, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: content, finish_reason }],
});
const fails =
  (status: number, body: string, headers = {}): Answer =>
  (response) => {
    response.writeHead(status, headers).end(body);
  };

const hi: ModelRequest = { messages: [{ role: 'user', content: 'Hi' }] };

describe('openAIModel', () => {
  test('streams text and reasoning, and reports the usage', async () => {
    const { model, requests } = await serve(
      streams(
        delta({ role: 'assistant', content: '' }),
        delta({ reasoning_content: 'A greeting.' }),
        delta({ content: 'Grüß' }),
        delta({ content: ' dich' }),
        delta({}, 'stop'),
        {
          choices: [],
          usage: {
            prompt_tokens: 9,
            completion_tokens: 3,
            prompt_tokens_details: { cached_tokens: 4 },
          },
        },
      ),
    );
    const parts: string[] = [];
    const answer = await completeModel(model, hi, { onText: (text) => parts.push(text) });

    expect(parts).toEqual(['Grüß', ' dich']);
    expect(answer.message.content).toEqual([
      { type: 'reasoning', text: 'A greeting.' },
      { type: 'text', text: 'Grüß dich' },
    ]);
    expect(answer.finishReason).toBe('stop');
    expect(answer.usage).toEqual({
      model: 'some-model',
      inputTokens: 9,
      outputTokens: 3,
      cacheReadTokens: 4,
    });
    expect(requests).toEqual([
      {
        url: '/v1/chat/completions',
        key: 'Bearer a-key',
        body: {
          model: 'some-model',
          messages: [{ role: 'user', content: 'Hi' }],
          stream: true,
          stream_options: { include_usage: true },
        },
      },
    ]);
  });

  test('puts parallel tool calls together, also one that is not JSON', async () => {
    const call = (index: number, id: string | undefined, fn: object) =>
      delta({ tool_calls: [{ index, id, function: fn }] });
    const { model } = await serve(
      streams(
        call(0, 'a', { name: 'read_file', arguments: '' }),
        call(0, undefined, { arguments: '{"path":' }),
        call(1, 'b', { name: 'list_files', arguments: '' }),
        call(0, undefined, { arguments: '"x"}' }),
        call(2, 'c', { name: 'bash', arguments: '{"comm' }),
        delta({}, 'tool_calls'),
      ),
    );
    const { toolCalls, finishReason } = await completeModel(model, hi);

    expect(finishReason).toBe('tool-calls');
    expect(toolCalls).toEqual([
      { type: 'tool-call', toolCallId: 'a', toolName: 'read_file', input: { path: 'x' } },
      { type: 'tool-call', toolCallId: 'b', toolName: 'list_files', input: {} },
      { type: 'tool-call', toolCallId: 'c', toolName: 'bash', invalidInput: '{"comm' },
    ]);
  });

  test('sends a conversation with its tools and their results', async () => {
    const { model, requests } = await serve(streams(delta({ content: 'Ok' }, 'stop')));
    const tool = {
      name: 'read_file',
      description: 'Reads a file',
      parameters: { type: 'object' as const, properties: { path: { type: 'string' } } },
    };
    await completeModel(model, {
      system: 'You read files.',
      messages: [
        { role: 'user', content: [text('Read x'), text('and y')] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Both at once.' },
            { type: 'tool-call', toolCallId: 'a', toolName: 'read_file', input: { path: 'x' } },
            { type: 'tool-call', toolCallId: 'b', toolName: 'read_file', invalidInput: '{"pa' },
          ],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'a', toolName: 'read_file', output: { lines: 2 } },
            {
              type: 'tool-result',
              toolCallId: 'b',
              toolName: 'read_file',
              output: 'Not JSON.',
              isError: true,
            },
          ],
        },
      ],
      tools: [tool],
      toolChoice: 'none',
      maxOutputTokens: 100,
    });

    const called = (id: string, args: string) => ({
      id,
      type: 'function',
      function: { name: 'read_file', arguments: args },
    });
    expect(requests[0]?.body).toMatchObject({
      messages: [
        { role: 'system', content: 'You read files.' },
        { role: 'user', content: 'Read x\n\nand y' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [called('a', '{"path":"x"}'), called('b', '{}')],
        },
        { role: 'tool', tool_call_id: 'a', content: '{"lines":2}' },
        { role: 'tool', tool_call_id: 'b', content: 'Error: Not JSON.' },
      ],
      tools: [{ type: 'function', function: tool }],
      tool_choice: 'none',
      max_completion_tokens: 100,
    });
  });

  test('refuses a file instead of leaving it out', async () => {
    const { model } = await serve();
    const file = { type: 'file' as const, data: 'aGk=', mediaType: 'image/png' };
    const request: ModelRequest = { messages: [{ role: 'user', content: [file] }] };
    await expect(completeModel(model, request)).rejects.toThrow('only takes text');
  });

  test('an error says what the server said, and whether to try again', async () => {
    const { model, requests } = await serve(
      fails(429, JSON.stringify({ error: { message: 'Slow down' } }), { 'retry-after': '0' }),
      fails(502, '<html>Bad gateway</html>'),
      streams(delta({ content: 'Ok' }, 'stop')),
      fails(401, JSON.stringify({ error: { message: 'Wrong key' } })),
    );
    const errors: string[] = [];
    const retrying = withRetry(model, {
      delay: 1,
      onRetry: ({ error }) => errors.push((error as Error).message),
    });

    expect((await completeModel(retrying, hi)).text).toBe('Ok');
    expect(errors).toEqual([
      'The model API answered 429: Slow down',
      'The model API answered 502: <html>Bad gateway</html>',
    ]);
    await expect(completeModel(retrying, hi)).rejects.toThrow('answered 401: Wrong key');
    expect(requests).toHaveLength(4);
  });

  test('an answer that breaks off is no answer', async () => {
    const part = delta({ content: 'Half an ans' });
    const { model } = await serve(
      // An error in the stream, a connection that is lost, and one that closes too early.
      streams(part, { error: { message: 'Overloaded', type: 'server_error', code: null } }),
      (response) => {
        send(response, part);
        setImmediate(() => response.destroy());
      },
      streams(part),
    );
    for (const message of ['Overloaded', 'terminated', 'before it was finished']) {
      const error = await completeModel(model, hi).then(
        () => undefined,
        (reason: Error) => reason,
      );
      expect(error?.message).toContain(message);
      expect(isRetryableError(error)).toBe(true);
    }
  });

  test('ends the request when the signal aborts', async () => {
    const closed = vi.fn();
    const { model } = await serve((response) => {
      response.on('close', closed);
      send(response, delta({ content: 'Half' }));
    });
    const stop = new AbortController();
    const reason = new Error('Enough');
    const onText = () => stop.abort(reason);

    await expect(completeModel(model, hi, { signal: stop.signal, onText })).rejects.toBe(reason);
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });
});

const text = (value: string) => ({ type: 'text' as const, text: value });

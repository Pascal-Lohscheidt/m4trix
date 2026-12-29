import { cutError, cutJson, jsonText } from '../text.js';
import type { AnyToolDefinition } from '../tool.js';
import { describeCause } from '../tool-errors.js';
import type { ToolSource } from '../tool-source.js';
import { abortable } from './abortable.js';
import { sourceOver, toolOverTools, toolsOf } from './inner-tools.js';
import { signaturesOf } from './signatures.js';

/** What the code may use from outside of its sandbox. */
export type CodeSandboxOptions = {
  /**
   * Runs one of the tools and gives its output as JSON. Rejects with an `Error` that says what went
   * wrong, and for every call after the code has ended.
   */
  readonly call: (tool: string, input: unknown) => Promise<unknown>;
  /** Aborted when the agent's run ends, and once the code has ended: stop it for good then. */
  readonly signal: AbortSignal;
};

/**
 * Runs code that a model wrote and gives what it returns (see {@link codeTool}). `code` is the body
 * of an async function in which `tools.<name>(input)` runs `call(name, input)`.
 */
export type CodeSandbox = (code: string, options: CodeSandboxOptions) => unknown;

/** What {@link codeTool} takes. */
export type CodeToolOptions = {
  /** The tools the code can call: a list as in `tools.with`, or one source. */
  readonly tools: ToolSource | ReadonlyArray<AnyToolDefinition | ToolSource>;
  /** Your sandbox. `@m4trix/core` has none: see {@link codeTool} for what it has to do. */
  readonly run: CodeSandbox;
};

/** Code calls many tools and may let an error through: its message has to say which one failed. */
function namingTool(tool: string, error: unknown): unknown {
  const message = describeCause(error);
  if (message.includes(JSON.stringify(tool))) return error;
  return new Error(`Tool ${JSON.stringify(tool)} failed: ${message}`);
}

const DESCRIPTION = `Runs JavaScript that works with the functions below. Use it to chain several \
calls, to do the same for many items, and to return only what matters of large results.

\`code\` is the body of an async function: await the calls, and return a result that is JSON. A call \
that fails throws an error that says why. A call that is still running when the code ends is \
cancelled. Count on nothing but JavaScript and \`tools\`: no imports, no network, no files.

`;

/**
 * One tool, `run_code`, with which the model writes code that calls `tools` as functions, instead
 * of calling them one by one. It saves model calls when the steps are clear, and tokens when results
 * are large, as only what the code returns goes to the model.
 *
 * ```ts
 * const all = await tools.with([codeTool({ tools: [mcpTools(github)], run: sandbox })]);
 * ```
 *
 * The model reads a TypeScript signature of every tool, made from its schemas. A call from the code
 * works as if the model had made it: the input is checked, it gets the agent's layers and a span of
 * its own, and it is cancelled when the run ends. Add the tools to the agent as well if the model
 * should also call them directly. It has to for a call that needs an approval: in code such a call
 * fails, because nobody can be asked while the code waits.
 *
 * When the server dies while the code is at work, all of it runs again. It does not when one of
 * `tools` must not run twice (see `Tool#rerunAfterCrash`): then the model is told that nobody knows
 * what the code has done.
 *
 * **`run` executes code that nobody has read.** The model may have been talked into it by a web page
 * or a tool result, so take it for the code of an attacker. A sandbox that is safe
 *
 * - runs the code in a process, a virtual machine or an isolate of its own (a container without
 *   privileges, a hosted sandbox, an `isolated-vm` isolate, WebAssembly);
 * - has no network, no files, no environment variables and no secrets;
 * - limits time and memory, and kills the code when `signal` aborts (`while (true) {}` listens to
 *   no signal);
 * - passes inputs, outputs and error messages in and out as JSON text, never as live objects.
 *
 * `new Function`, `eval` and the `node:vm` module are **no** sandbox: code gets out of them, with all
 * the rights of your process. And a sandbox only guards your machine: with the tools, the code can do
 * all that they can, as often as it likes: use `needsApproval` for what a person has to agree to.
 */
export function codeTool(options: CodeToolOptions): ToolSource {
  const { run } = options;
  return sourceOver(options.tools, async (ctx) => {
    const tools = await toolsOf(options.tools, ctx);
    if (tools.length === 0) return [];
    const tool = toolOverTools({
      name: 'run_code',
      description: DESCRIPTION + signaturesOf(tools),
      parameters: {
        type: 'object',
        properties: { code: { type: 'string', description: 'The body of the function' } },
        required: ['code'],
      },
      tools,
      execute: async (callTool, { input, signal, toolCallId }) => {
        const result = await abortable(signal, async (runSignal) => {
          const code = new AbortController();
          runSignal.addEventListener('abort', () => code.abort(runSignal.reason));
          let count = 0;
          const start = async (name: string, given: unknown): Promise<unknown> => {
            code.signal.throwIfAborted();
            count += 1;
            // A copy, that shares nothing with the sandbox.
            const copy = JSON.parse(jsonText(given ?? {}));
            try {
              return await callTool(name, copy, {
                signal: code.signal,
                toolCallId: `${toolCallId}_${count}`,
              });
            } catch (error) {
              code.signal.throwIfAborted();
              throw namingTool(name, error);
            }
          };
          const call = (name: string, given: unknown): Promise<unknown> => {
            const calling = start(name, given);
            // Code that does not wait for a call must not end the process when that fails.
            calling.catch(() => {});
            return calling;
          };
          try {
            return await run(String(input.code), { call, signal: code.signal });
          } catch (error) {
            throw cutError(error);
          } finally {
            code.abort(new Error('The code has ended'));
          }
        });
        try {
          return cutJson(result);
        } catch (error) {
          throw new Error(`The result of the code is not JSON: ${describeCause(error)}`);
        }
      },
    });
    return [tool];
  });
}

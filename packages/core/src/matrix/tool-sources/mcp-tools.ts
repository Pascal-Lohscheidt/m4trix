import { sharedMap } from '../shared-map.js';
import { cutError, jsonText } from '../text.js';
import type { AnyToolDefinition, BoundTool } from '../tool.js';
import { TOOL_NAME_PATTERN, Tool } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolJsonSchema } from '../tool-formatters.js';
import type { ToolSource } from '../tool-source.js';
import { abortable } from './abortable.js';
import { isRecord } from './json-schema-tool.js';
import { outputOf } from './mcp-result.js';
import { wellFormed, withPlainRoot } from './well-formed-schema.js';

/** The most pages of a tool list that are read. */
const MAX_PAGES = 100;
/** How long a server may take to list its tools, all pages together. */
const MAX_LIST_SECONDS = 30;
/** How long a server that took longer is left alone: the next agent would wait as long. */
const PAUSE_SECONDS = 60;
/** How long a call may take while the server keeps reporting progress. */
const MAX_CALL_MINUTES = 10;
/** The longest a tool's name, description and schema may be together, as JSON. So its output schema. */
const MAX_TOOL_CHARS = 50_000;
const MAX_NAME_CHARS = 64;
const PREFIX_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;

/** What {@link mcpTools} tells a client about a request. */
export type McpRequestOptions = {
  /** Aborted when the answer is no longer needed. */
  readonly signal?: AbortSignal;
  /**
   * Set for lists: ask the server, also when the client still has an answer. Version 2 of the SDK
   * keeps a list for as long as the server says it may.
   */
  readonly cacheMode?: 'refresh';
};

/**
 * What {@link mcpTools} tells a client about a call. The second argument of `callTool` holds the
 * options in version 2 of the official SDK, and a schema of the result in version 1, which takes
 * the options third. So this is both, and is given twice.
 */
export type McpCallOptions = McpRequestOptions & {
  /** Asks the server to say how far it is, and gives it more time whenever it does. */
  readonly onprogress?: (progress: unknown) => void;
  readonly resetTimeoutOnProgress?: boolean;
  /** Milliseconds after which the call fails, whatever progress the server reports. */
  readonly maxTotalTimeout?: number;
  /** What older releases of version 1 call on the schema. Lets every result through. */
  parse(result: unknown): unknown;
  /** What newer releases of version 1 call on it. */
  safeParse(result: unknown): unknown;
};

/**
 * What {@link mcpTools} needs of an MCP client: the `Client` of the official TypeScript SDK has it
 * (`@modelcontextprotocol/client`, or `@modelcontextprotocol/sdk` before version 2).
 */
export type McpClient = {
  listTools(
    params?: { cursor?: string },
    options?: McpRequestOptions,
  ): Promise<{
    readonly tools: ReadonlyArray<{ readonly name: string; readonly inputSchema: object }>;
    readonly nextCursor?: string | undefined;
  }>;
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    options?: McpCallOptions,
    sameOptions?: McpCallOptions,
  ): Promise<unknown>;
};

/** Which tools of a server {@link mcpTools} gives an agent, and under which names. */
export type McpToolsOptions = {
  /**
   * Put before the name of every tool: `create_issue` becomes `github_create_issue`. Give each
   * server one: two servers, or a server and your app, may have tools of the same name, which
   * `tools.with` refuses. 1 to 32 letters, digits, `_` or `-`.
   */
  readonly prefix?: string;
  /**
   * Only these tools, by the names the server gives them. The server's other tools, those it adds
   * later too, stay out. A name it does not have is passed over.
   */
  readonly include?: ReadonlyArray<string>;
  /**
   * Whether a call of the tool `name`, as the server calls it, runs again when your server died in the
   * middle of it: see `Tool#rerunAfterCrash`. Default: it does, unless somebody has approved the call.
   *
   * ```ts
   * mcpTools(client, { rerunAfterCrash: (name) => name !== 'create_payment' });
   * ```
   */
  readonly rerunAfterCrash?: (name: string) => boolean;
};

/** The tools of an MCP server, as {@link mcpTools} returns them. */
export type McpToolSource = ToolSource & {
  /** Asks the server for its tools again, the next time an agent needs them. */
  refresh(): void;
};

/* ─── Names ─── */

/** A short text that differs for (almost) all `text`: FNV-1a, base 36. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * A name that providers accept for each of the server's `names`, no two alike. A name that had to
 * be changed gets a suffix when it is cut or looks like another one. The suffix goes by the name
 * alone, so that it stays the same whatever else the server lists. Names without a place are
 * missing.
 */
function validNames(names: ReadonlyArray<string>, prefix: string): ReadonlyMap<string, string> {
  const isValid = (name: string) => TOOL_NAME_PATTERN.test(name);
  const cleaned = new Map(names.map((name) => [name, prefix + name.replace(/[^\w-]/g, '_')]));
  const uses = new Map<string, number>();
  for (const name of cleaned.values()) uses.set(name, (uses.get(name) ?? 0) + 1);

  const exact = names.filter((name) => isValid(prefix + name));
  const taken = new Set(exact.map((name) => prefix + name));
  const valid = new Map(exact.map((name) => [name, prefix + name]));
  for (const [name, clean] of cleaned) {
    if (valid.has(name)) continue;
    const suffix = `_${hashOf(name)}`;
    const isClear = isValid(clean) && uses.get(clean) === 1;
    const given = isClear ? clean : clean.slice(0, MAX_NAME_CHARS - suffix.length) + suffix;
    if (taken.has(given)) continue;
    taken.add(given);
    valid.set(name, given);
  }
  return valid;
}

/* ─── The list ─── */

type ListedTool = Record<string, unknown> & { readonly name: string };

/** Every page of the list, each tool once. What is no tool is passed over. */
async function readList(
  client: McpClient,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ListedTool>> {
  const tools = new Map<string, ListedTool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = cursor === undefined ? undefined : { cursor };
    const listed: unknown = await abortable(signal, (own) =>
      client.listTools(params, { signal: own, cacheMode: 'refresh' }),
    );
    const { tools: found, nextCursor } = isRecord(listed) ? listed : {};
    for (const tool of Array.isArray(found) ? found : []) {
      if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name === '') continue;
      if (!tools.has(tool.name)) tools.set(tool.name, tool as ListedTool);
    }
    // Any text is a cursor, an empty one too.
    if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return tools;
}

class LateListError extends Error {}

/** The list, given up with a `LateListError` when it takes too long. */
async function readListInTime(client: McpClient): Promise<ReadonlyMap<string, ListedTool>> {
  const late = new AbortController();
  const timer = setTimeout(() => {
    const reason = `The MCP server did not list its tools within ${MAX_LIST_SECONDS} seconds`;
    late.abort(new LateListError(reason));
  }, MAX_LIST_SECONDS * 1000);
  try {
    return await readList(client, late.signal).catch((error: unknown) => {
      if (late.signal.aborted) throw error;
      // The list may have changed between two pages, which ends the old cursors.
      return readList(client, late.signal);
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ─── The tools ─── */

const outputSchemas = sharedMap<AnyToolDefinition, Record<string, unknown>>('output-schemas/1');

/** The JSON Schema a server gives for the output of one of its tools, if it does and it is not huge. */
export const mcpOutputSchemaOf = (tool: AnyToolDefinition): Record<string, unknown> | undefined =>
  outputSchemas.get(tool);

/** What a model is told about a listed tool; `undefined` for a tool that no agent could use. */
function toldAbout(tool: ListedTool, name: string): ToolJsonSchema | undefined {
  const { description, title, inputSchema, execution } = tool;
  if (!isRecord(inputSchema) || inputSchema.type !== 'object') return undefined;
  // It only runs as a task, which a plain call may not start.
  if (isRecord(execution) && execution.taskSupport === 'required') return undefined;
  const texts = [description, title, tool.name];
  try {
    const json = jsonText({
      name,
      description: texts.find((text) => typeof text === 'string' && text.trim() !== '') as string,
      parameters: withPlainRoot(wellFormed(inputSchema)),
    });
    return json.length <= MAX_TOOL_CHARS ? (JSON.parse(json) as ToolJsonSchema) : undefined;
  } catch {
    return undefined; // it holds a value that is not JSON
  }
}

/** What a listed tool says of its output; `undefined` when that is no schema, or a huge one. */
function outputSchemaOf({ outputSchema }: ListedTool): Record<string, unknown> | undefined {
  if (!isRecord(outputSchema)) return undefined;
  try {
    return jsonText(outputSchema).length <= MAX_TOOL_CHARS ? outputSchema : undefined;
  } catch {
    return undefined; // it holds a value that is not JSON
  }
}

/** Whether the server means that it has no such tool, as an error or as a result that is one. */
function saysUnknown(error: unknown): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === -32602 || code === -32601) return true;
  const start = String(message).slice(0, 300);
  return /\btool\b/i.test(start) && /\b(unknown|not found|disabled|no such)\b/i.test(start);
}

/**
 * The tools of an MCP server, for `tools.with` in an agent's logic. `client` is a connected client
 * of the official SDK; whether it runs a process or talks HTTP is up to you.
 *
 * ```ts
 * const github = mcpTools(client, { prefix: 'github' });
 * // in the logic of an agent
 * const all = await tools.with([github]);
 * ```
 *
 * Make it once per client and keep it, as it keeps the list:
 *
 * - The server is asked for its tools once, by the first agent that needs them, and again after a
 *   call says that a tool is unknown, or after `github.refresh()`. Call that when the server says
 *   that its tools changed: `new Client(info, { listChanged: { tools: { autoRefresh: false,
 *   onChanged: () => github.refresh() } } })`.
 * - When a server cannot be asked, `tools.with` rejects; the next agent asks again. So it does when
 *   the server takes longer than 30 seconds, and then for the next minute without asking again.
 *   When it had listed its tools before, those stay.
 * - Names that a provider would refuse are changed (`repo.read` becomes `repo_read`), and called
 *   by their own name. What it would refuse in a schema is taken out. Left out are tools whose
 *   schema is not an object or is huge (more than 50,000 characters, the description included), and
 *   those that only run as tasks. A tool with a huge `outputSchema` stays; a {@link codeTool} then
 *   does not say what it returns.
 *
 * About calls:
 *
 * - The server checks the input; its message goes to the model, as does any other error.
 * - The output is the structured content if there is any, else the text. A model cannot get images,
 *   audio and other files this way: a note says what was left out. Output of more than 100,000
 *   characters is cut.
 * - When the run ends, the call is cancelled. The client's own timeout applies (60 seconds in the
 *   SDK), counted anew whenever the server reports progress, for 10 minutes at most.
 *
 * **A server writes text that your model reads**: names, descriptions, schemas, results. It can
 * tell your model to do things with your other tools. Connect servers you trust, use `include`,
 * and give the agent no tool that would be dangerous in the hands of the server.
 */
export function mcpTools(client: McpClient, options: McpToolsOptions = {}): McpToolSource {
  const { prefix, include, rerunAfterCrash } = options;
  if (prefix !== undefined && !PREFIX_PATTERN.test(prefix)) {
    throw new ToolDefinitionError(
      prefix,
      `Invalid prefix ${JSON.stringify(prefix)} for the tools of an MCP server: use 1 to 32 ` +
        'letters, digits, underscores or dashes',
    );
  }

  /** The server's names in the order in which the model gets the tools. */
  let order: ReadonlyArray<string> = [];
  let known: ReadonlyArray<AnyToolDefinition> | undefined;
  /** The list every asker gets; `undefined` when the server has to be asked. */
  let listing: Promise<ReadonlyArray<AnyToolDefinition>> | undefined;
  /** When to ask again, after a list that did not come in time. */
  let pausedUntil = Number.POSITIVE_INFINITY;
  const refresh = (): void => {
    listing = undefined;
    pausedUntil = Number.POSITIVE_INFINITY;
  };

  const call = async (name: string, input: Record<string, unknown>, signal: AbortSignal) => {
    try {
      const result = await abortable(signal, (own) => {
        const both: McpCallOptions = {
          signal: own,
          onprogress: () => {},
          resetTimeoutOnProgress: true,
          maxTotalTimeout: MAX_CALL_MINUTES * 60_000,
          // What the result holds is for `outputOf` to find out.
          parse: (data) => data,
          safeParse: (data) => ({ success: true, data }),
        };
        return client.callTool({ name, arguments: input }, both, both);
      });
      return outputOf(result);
    } catch (error) {
      if (!signal.aborted && isRecord(error) && saysUnknown(error)) refresh();
      throw cutError(error);
    }
  };

  const define = (tool: ListedTool, name: string): AnyToolDefinition | undefined => {
    const told = toldAbout(tool, name);
    if (!told) return undefined;
    // The server checks the input against its own schema.
    const definition = Tool.fromJsonSchema({
      name,
      description: told.description,
      parameters: { type: 'object' },
      execute: ({ input, signal }) => call(tool.name, input, signal),
      ...(rerunAfterCrash && { rerunAfterCrash: rerunAfterCrash(tool.name) }),
    });
    const toJsonSchema = () => structuredClone(told);
    const defined = {
      ...definition,
      toJsonSchema,
      bind: (bindOptions: Parameters<typeof definition.bind>[0]): BoundTool => ({
        ...definition.bind(bindOptions),
        toJsonSchema,
      }),
    } as unknown as AnyToolDefinition;
    const outputSchema = outputSchemaOf(tool);
    if (outputSchema) outputSchemas.set(defined, outputSchema);
    return defined;
  };

  const ask = (): Promise<ReadonlyArray<AnyToolDefinition>> => {
    const asked = readListInTime(client).then(
      (listed) => {
        const names = [...listed.keys()].filter((name) => include?.includes(name) ?? true);
        const valid = validNames(names, prefix === undefined ? '' : `${prefix}_`);
        // Providers cache a prompt from its start: what was there stays in its place.
        const inOrder = [...new Set([...order, ...names])].filter((name) => valid.has(name));
        const defined = inOrder.flatMap((name) => {
          return define(listed.get(name) as ListedTool, valid.get(name) as string) ?? [];
        });
        // Else the tools have changed since, and the next one to ask gets them.
        if (listing === asked) {
          order = inOrder;
          known = defined;
        }
        return defined;
      },
      (error: unknown) => {
        if (listing === asked) {
          if (error instanceof LateListError) pausedUntil = Date.now() + PAUSE_SECONDS * 1000;
          else refresh();
        }
        if (known) return known;
        throw error;
      },
    );
    listing = asked;
    return asked;
  };

  const source: ToolSource = ({ signal }) =>
    abortable(signal, () => {
      if (Date.now() >= pausedUntil) refresh();
      return listing ?? ask();
    });
  return Object.assign(source, { refresh });
}

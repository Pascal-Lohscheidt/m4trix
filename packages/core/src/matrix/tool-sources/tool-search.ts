import { CALL_TOOL_NAME } from '../chat/event-names.js';
import { cutJson, cutText } from '../text.js';
import type { AnyToolDefinition } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolJsonSchema } from '../tool-formatters.js';
import type { ToolSource } from '../tool-source.js';
import { sourceOver, toolOverTools, toolsOf } from './inner-tools.js';

/** How long the list of names in the description of `search_tools` may be. */
const MAX_NAMES_CHARS = 2_000;

/** What {@link toolSearch} takes. */
export type ToolSearchOptions = {
  /** The tools to search: a list as in `tools.with`, or one source such as `mcpTools(client)`. */
  readonly tools: ToolSource | ReadonlyArray<AnyToolDefinition | ToolSource>;
  /** The most tools one search finds. Defaults to 5. */
  readonly limit?: number;
};

/* ─── Ranking ─── */

/** Words that say nothing about a tool. */
const FILLERS = new Set(
  'a an and are as at by can for from in into is it me my of on or that the this to tool with'.split(
    ' ',
  ),
);

/** The words of a text or a name: `listIssues`, `list_issues` and `list issues` are the same. */
const wordsOf = (text: string): ReadonlyArray<string> => {
  const spaced = text.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').toLowerCase();
  return (spaced.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !FILLERS.has(word));
};

/** `issue` finds `issues` and the other way round. */
const isAlike = (one: string, other: string): boolean => {
  if (one === other) return true;
  if (Math.min(one.length, other.length) < 3) return false;
  return one.startsWith(other) || other.startsWith(one);
};

/**
 * The tools that share words with `query`, best first. A word in the name counts three times as
 * much as one in the description, and a word that few tools have more than one that many have.
 */
function rank(tools: ReadonlyArray<ToolJsonSchema>, query: string): ReadonlyArray<ToolJsonSchema> {
  const entries = tools.map((tool) => ({
    tool,
    name: [...new Set(wordsOf(tool.name))],
    description: [...new Set(wordsOf(tool.description))],
    score: 0,
  }));
  for (const asked of new Set(wordsOf(query))) {
    const hits = entries.flatMap((entry) => {
      const isIn = (words: ReadonlyArray<string>) => words.some((word) => isAlike(word, asked));
      const weight = (isIn(entry.name) ? 3 : 0) + (isIn(entry.description) ? 1 : 0);
      return weight > 0 ? [{ entry, weight }] : [];
    });
    const rarity = Math.log(1 + tools.length / hits.length);
    for (const { entry, weight } of hits) entry.score += weight * rarity;
  }
  // Sorting keeps the order of tools with the same score.
  return entries
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ tool }) => tool);
}

/* ─── The tools ─── */

/** All names, or how they start when there are too many. */
function describeNames(names: ReadonlyArray<string>): string {
  const all = names.join(', ');
  if (all.length <= MAX_NAMES_CHARS) return `The tools there are: ${all}`;
  const startsOf = (words: number) => [
    ...new Set(
      names.map((name) => {
        const start = name
          .split(/([_-]+)/)
          .slice(0, words * 2)
          .join('');
        return start === name ? name : `${start}…`;
      }),
    ),
  ];
  const starts = [3, 2, 1].map((words) => startsOf(words).join(', '));
  const fitting = starts.find((text) => text.length <= MAX_NAMES_CHARS) ?? (starts[2] as string);
  return `The names of the tools there are start with: ${cutText(fitting, MAX_NAMES_CHARS)}`;
}

/**
 * Many tools behind two: `search_tools` finds some by what they do, `call_tool` runs one. For
 * sets that are too large to give to a model at once, such as those of a few MCP servers: every
 * tool costs tokens in each call, and a model chooses worse among hundreds.
 *
 * ```ts
 * const all = await tools.with([toolSearch({ tools: [mcpTools(github), mcpTools(jira)] })]);
 * ```
 *
 * - The model is told the names of the tools (how they start, when there are many), and gets the
 *   descriptions and schemas of those it finds. The search compares words, it knows no synonyms.
 * - What was found is **not** added to the agent's tools: a request with other tools than before
 *   loses the provider's prompt cache, and current Claude models refuse it when it hands their
 *   earlier thinking back. So keep the few tools that an agent always needs outside, next to this.
 * - A tool runs as if the agent had it: its input is checked, it gets the agent's layers, its
 *   signal and a span of its own, and `call_tool` needs an approval when the tool does.
 *
 * With no tools to search, there is nothing to add.
 */
export function toolSearch(options: ToolSearchOptions): ToolSource {
  const { limit = 5 } = options;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ToolDefinitionError(
      'search_tools',
      `toolSearch: limit must be a positive integer; got ${limit}`,
    );
  }
  return sourceOver(options.tools, async (ctx) => {
    const tools = await toolsOf(options.tools, ctx);
    if (tools.length === 0) return [];
    return [searchTools(tools, limit), callTool(tools)];
  });
}

const searchTools = (tools: ReadonlyArray<AnyToolDefinition>, limit: number): AnyToolDefinition =>
  toolOverTools({
    name: 'search_tools',
    description:
      'Finds more tools by what they do, with their parameters. Run them with call_tool. Search ' +
      'here before you say that something cannot be done.\n\n' +
      describeNames(tools.map(({ schema }) => schema.name)),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A few words, such as "create issue"' },
      },
      required: ['query'],
    },
    tools: [],
    execute: async (_, { input }) => {
      const schemas = tools.map((tool) => tool.toJsonSchema());
      const found = rank(schemas, String(input.query)).slice(0, limit);
      if (found.length > 0) return cutJson({ tools: found });
      return { tools: [], hint: 'No tool has any of these words. Try others.' };
    },
  });

const callTool = (tools: ReadonlyArray<AnyToolDefinition>): AnyToolDefinition =>
  toolOverTools({
    name: CALL_TOOL_NAME,
    description: 'Runs a tool that search_tools has found.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name of the tool' },
        input: { type: 'object', description: 'What the parameters of the tool ask for' },
      },
      required: ['name', 'input'],
    },
    tools,
    passesOn: ({ name, input }) => ({ tool: String(name), input }),
    // Whoever has to approve the call did: this tool asked for it in the name of the other.
    execute: (call, { input: { name, input }, signal, toolCallId }) =>
      call(String(name), input, { signal, toolCallId, approved: true }),
  });

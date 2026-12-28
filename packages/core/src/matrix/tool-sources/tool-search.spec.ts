// @vitest-environment node
import { Redacted } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { AgentNetworkEvent, S } from '../agent-network/agent-network-event.js';
import { DependencyLayer, type DependencyLayerDef } from '../dependency-layer.js';
import {
  AgentToolCollection,
  type AnyToolDefinition,
  type BoundTool,
  Tool,
  type ToolRunControls,
} from '../tool.js';
import { ToolApprovalError, ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource } from '../tool-source.js';
import { toolSearch } from './tool-search.js';

const named = (name: string, description = `The tool ${name}`) =>
  Tool.of({ name, description })
    .input(S.Struct({ id: S.String }))
    .output(S.String)
    .define(({ input }) => `${name} ran with ${input.id}`);

const github = [
  named('github_create_issue', 'Opens a new issue in a repository'),
  named('github_list_issues', 'Lists the issues of a repository'),
  named('github_merge_pull_request', 'Merges a pull request'),
];
const mail = named('sendMail', 'Sends a message to a person');

/** The two tools as an agent has them, with what it gives to its tools. */
const inAgent = async (
  source: ToolSource,
  {
    layers = {},
    emit = () => {},
    ...controls
  }: ToolRunControls & {
    layers?: Record<string, unknown>;
    emit?: (event: unknown) => void;
  } = {},
) => {
  const all = await new AgentToolCollection<AnyToolDefinition>(
    [],
    layers as never,
    emit,
    undefined,
    controls,
  ).with([source]);
  const run = (name: string) => {
    const tool = all.toTools().find(({ schema }) => schema.name === name);
    return (input: unknown) => {
      if (!tool) throw new Error(`no tool ${name}`);
      return tool.executeForModel(input);
    };
  };
  return {
    schemas: all.toJsonSchemas(),
    search: async (query: string) => {
      const result = await run('search_tools')({ query });
      return (result.ok && result.output) as { tools: Array<{ name: string }>; hint?: string };
    },
    call: (name: string, input: unknown) => run('call_tool')({ name, input }),
  };
};

const found = ({ tools }: { tools: ReadonlyArray<{ name: string }> }) =>
  tools.map(({ name }) => name);

describe('search_tools', () => {
  test('finds tools by the words of their names and descriptions, best first', async () => {
    const { search } = await inAgent(toolSearch({ tools: [...github, mail] }));

    expect(found(await search('create an issue'))).toEqual([
      'github_create_issue',
      'github_list_issues',
    ]);
    expect(found(await search('Pull Request'))).toEqual(['github_merge_pull_request']);
    expect(found(await search('message'))).toEqual(['sendMail']);
    expect(found(await search('send mail'))).toEqual(['sendMail']);
    expect(found(await search('github_list_issues'))[0]).toBe('github_list_issues');
  });

  test('gives what the model needs to call them', async () => {
    const { search } = await inAgent(toolSearch({ tools: [mail] }));

    expect(await search('mail')).toEqual({
      tools: [
        {
          name: 'sendMail',
          description: 'Sends a message to a person',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
      ],
    });
  });

  test('says so when it finds nothing, also for words that say nothing', async () => {
    const { search } = await inAgent(toolSearch({ tools: [...github, mail] }));
    const nothing = { tools: [], hint: 'No tool has any of these words. Try others.' };

    expect(await search('weather')).toEqual(nothing);
    expect(await search('the tool to')).toEqual(nothing);
    expect(await search('')).toEqual(nothing);
    // Two letters are too few to go by.
    expect(await search('gi')).toEqual(nothing);
  });

  test('finds `limit` tools at most, 5 by default, in the order of the list when equal', async () => {
    const same = Array.from({ length: 8 }, (_, index) => named(`report_${index}`, 'Reports'));

    const five = await inAgent(toolSearch({ tools: same }));
    const two = await inAgent(toolSearch({ tools: same, limit: 2 }));

    expect(found(await five.search('report'))).toEqual([
      'report_0',
      'report_1',
      'report_2',
      'report_3',
      'report_4',
    ]);
    expect(found(await two.search('report'))).toEqual(['report_0', 'report_1']);
  });

  test('works in other languages', async () => {
    const { search } = await inAgent(
      toolSearch({ tools: [named('a', 'Überweisung ausführen'), named('b', '天気 予報')] }),
    );

    expect(found(await search('überweisung'))).toEqual(['a']);
    expect(found(await search('天気'))).toEqual(['b']);
  });

  test('names all tools, or how their names start when there are many', async () => {
    const few = await inAgent(toolSearch({ tools: [...github, mail] }));
    const many = await inAgent(
      toolSearch({
        tools: ['github', 'jira', 'slack'].flatMap((server) =>
          Array.from({ length: 200 }, (_, index) => named(`${server}_${index % 2}_thing_${index}`)),
        ),
      }),
    );
    const lone = await inAgent(
      toolSearch({ tools: Array.from({ length: 900 }, (_, index) => named(`tool${index}`)) }),
    );
    const description = (all: typeof few) => all.schemas[0]?.description ?? '';

    expect(description(few)).toMatch(
      /The tools there are: github_create_issue, github_list_issues, github_merge_pull_request, sendMail$/,
    );
    expect(description(many)).toMatch(
      /start with: github_0_thing_…, github_1_thing_…, jira_0_thing_…, jira_1_thing_…, slack_0_thing_…, slack_1_thing_…$/,
    );
    expect(description(lone).length).toBeLessThan(2_400);
  });
});

describe('call_tool', () => {
  test('runs a tool with its input checked', async () => {
    const { call } = await inAgent(toolSearch({ tools: () => github }));

    expect(await call('github_list_issues', { id: '7' })).toEqual({
      ok: true,
      output: 'github_list_issues ran with 7',
    });
    expect(await call('github_list_issues', { id: 7 })).toMatchObject({
      ok: false,
      error: {
        kind: 'execution_error',
        message: expect.stringMatching(/Invalid input for tool "github_list_issues":\n- id: /),
      },
    });
  });

  test('says when there is no such tool, and when a tool fails', async () => {
    const broken = Tool.of({ name: 'broken', description: 'Fails' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => {
        throw new Error('disk full');
      });
    const { call } = await inAgent(toolSearch({ tools: [broken] }));

    expect(await call('constructor', {})).toMatchObject({
      error: { message: 'Tool "call_tool" failed: There is no tool "constructor"' },
    });
    expect(await call('broken', {})).toMatchObject({
      error: { message: 'Tool "call_tool" failed: Tool "broken" failed: disk full' },
    });
  });

  test('gives the output as JSON, without what is secret', async () => {
    const report = Tool.of({ name: 'report', description: 'Reports' })
      .input(S.Struct({}))
      .output(S.Struct({ at: S.Date, key: S.Redacted(S.String) }))
      .define(() => ({ at: new Date(0), key: Redacted.make('hunter2') }));
    const silent = Tool.of({ name: 'silent', description: 'Returns nothing' })
      .input(S.Struct({}))
      .output(S.Unknown)
      .define(() => undefined);
    const { call } = await inAgent(toolSearch({ tools: [report, silent] }));

    expect(await call('report', {})).toEqual({
      ok: true,
      output: { at: '1970-01-01T00:00:00.000Z', key: '<redacted>' },
    });
    expect(await call('silent', {})).toEqual({ ok: true, output: null });
  });

  test('hands the agent on: layers, principal, events, usage, a span and the call id', async () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find: (id: string) => string }>();
    const Progress = AgentNetworkEvent.of('progress', S.Struct({ step: S.Number }));
    const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
    const lookUp = Tool.of({ name: 'look_up', description: 'Looks a row up' })
      .input(S.Struct({ id: S.String }))
      .output(S.String)
      .dependsOn(Db)
      .emits([Progress])
      .emits([Asked], { reply: true })
      .define(({ input, layers, emit, principal, reportUsage }) => {
        emit(Progress.make({ step: 1 }));
        reportUsage({ inputTokens: 1 });
        return `${layers.Db.find(input.id)} for ${principal?.id}`;
      });
    const source = toolSearch({ tools: [lookUp, lookUpToo(Db)] });
    const spans: unknown[] = [];
    const emitted: unknown[] = [];
    const usage: unknown[] = [];

    const { call } = await inAgent(source, {
      layers: { Db: { find: (id: string) => `row ${id}` } },
      emit: (event) => emitted.push(event),
      principal: { id: 'ada' },
      reportUsage: (used, by) => usage.push([used, by]),
      emits: ['progress', 'asked'],
      tracing: {
        startRun: (_type: string, name: string, input: unknown) => {
          spans.push([name, input]);
          return { end: () => {} };
        },
      } as never,
    });
    const result = await call('look_up', { id: '7' });

    expect(result).toEqual({ ok: true, output: 'row 7 for ada' });
    expect(emitted).toMatchObject([{ name: 'progress', payload: { step: 1 } }]);
    expect(usage).toMatchObject([[{ inputTokens: 1 }, { tool: { name: 'look_up' } }]]);
    expect(spans).toEqual([
      ['call_tool', { name: 'look_up', input: { id: '7' } }],
      ['look_up', { id: '7' }],
    ]);

    // What the tools need is asked of the agent right away, not when one of them is called.
    await expect(inAgent(source)).rejects.toThrow(/"call_tool" needs the layer "Db"/);
    await expect(inAgent(source, { layers: { Db: {} }, emits: [] })).rejects.toThrow(
      /"call_tool" emits "progress"/,
    );
  });

  test('needs an approval when the tool does, and then runs it', async () => {
    const refunded: number[] = [];
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({ amount: S.Number }))
      .output(S.String)
      .needsApproval(({ amount }, { principal }) => amount > 100 && principal?.id !== 'boss')
      .define(({ input }) => {
        refunded.push(input.amount);
        return 'done';
      });
    const source = toolSearch({ tools: [refund] });
    const callTool = async (principal?: { id: string }) => {
      const all = await new AgentToolCollection([], {}, () => {}, undefined, { principal }).with([
        source,
      ]);
      return all.toTools()[1] as BoundTool;
    };
    const refunds = (amount: unknown) => ({ name: 'refund', input: { amount } });
    const tool = await callTool();

    expect(await tool.needsApproval(refunds(5))).toBe(false);
    expect(await tool.needsApproval(refunds(500))).toBe(true);
    expect(await (await callTool({ id: 'boss' })).needsApproval(refunds(500))).toBe(false);
    // Such calls fail anyway.
    expect(await tool.needsApproval(refunds('all'))).toBe(false);
    expect(await tool.needsApproval({ name: 'nobody', input: {} })).toBe(false);

    await expect(tool.executeForModel(refunds(500))).rejects.toBeInstanceOf(ToolApprovalError);
    expect(refunded).toEqual([]);
    const approved = await tool.executeForModel(refunds(500), { approved: true });
    expect(approved).toEqual({ ok: true, output: 'done' });
    expect(refunded).toEqual([500]);
  });

  test('works with a tool that was not made with `Tool`', async () => {
    const { schema, toJsonSchema, dependencyLayers, emitEvents } = named('own_kind');
    const execute = async () => ({ ok: true, output: { not: 'a string' } }) as never;
    const ownKind = {
      schema,
      toJsonSchema,
      dependencyLayers,
      emitEvents,
      bind: () => ({
        schema,
        toJsonSchema,
        needsApproval: async () => false,
        execute,
        executeForModel: execute,
      }),
    } as unknown as AnyToolDefinition;
    const { call } = await inAgent(toolSearch({ tools: [ownKind] }));

    // Its output is not what its schema says: it is given as it is.
    expect(await call('own_kind', {})).toEqual({ ok: true, output: { not: 'a string' } });
  });

  test('stops with the run, with its reason', async () => {
    let seen: AbortSignal | undefined;
    const wait = Tool.of({ name: 'wait', description: 'Waits' })
      .input(S.Struct({}))
      .output(S.String)
      .define(({ signal }) => {
        seen = signal;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('stopped')));
        });
      });
    const run = new AbortController();
    const { call } = await inAgent(toolSearch({ tools: [wait] }), { signal: run.signal });

    const waiting = call('wait', {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reason = new Error('run ended');
    run.abort(reason);

    await expect(waiting).rejects.toBe(reason);
    expect(seen?.aborted).toBe(true);
  });
});

/** A second tool with the same layer. */
const lookUpToo = (layer: DependencyLayerDef<string, unknown, S.Constraint>) =>
  Tool.of({ name: 'look_up_too', description: 'Looks a row up too' })
    .input(S.Struct({}))
    .output(S.String)
    .dependsOn(layer)
    .define(() => 'row');

describe('toolSearch', () => {
  test('asks its sources for the tools of this run, and passes their errors on', async () => {
    const perUser: ToolSource = ({ principal }) => [named(`of_${principal?.id}`)];

    const { schemas } = await inAgent(toolSearch({ tools: perUser }), { principal: { id: 'ada' } });
    expect(schemas[0]?.description).toContain('of_ada');

    const down = new Error('server is down');
    await expect(inAgent(toolSearch({ tools: [() => Promise.reject(down)] }))).rejects.toBe(down);
  });

  test('adds nothing when there is nothing to search', async () => {
    expect((await inAgent(toolSearch({ tools: [] }))).schemas).toEqual([]);
  });

  test('refuses two tools with one name, and a limit that is none', async () => {
    const twice = inAgent(toolSearch({ tools: [mail, () => [mail]] }));
    await expect(twice).rejects.toBeInstanceOf(ToolDefinitionError);
    await expect(twice).rejects.toThrow('Two tools are named "sendMail"');

    for (const limit of [0, 1.5, Number.NaN]) {
      expect(() => toolSearch({ tools: [], limit })).toThrow(
        `toolSearch: limit must be a positive integer; got ${limit}`,
      );
    }
  });

  test('is a source like any other', () => {
    expectTypeOf(toolSearch({ tools: [mail] })).toEqualTypeOf<ToolSource>();
  });
});

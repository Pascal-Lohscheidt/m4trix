import { describe, expect, expectTypeOf, test } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetworkEvent, S } from './agent-network/agent-network-event.js';
import { DependencyLayer } from './dependency-layer.js';
import type { ModelMessage } from './model/chat-model.js';
import { AgentToolCollection, type AnyToolDefinition, Tool } from './tool.js';
import { ToolDefinitionError } from './tool-errors.js';
import type { ToolSource, ToolSourceContext } from './tool-source.js';

const named = (name: string) =>
  Tool.of({ name, description: `The tool ${name}` })
    .input(S.Struct({}))
    .output(S.String)
    .define(() => `${name} ran`);

const Db = DependencyLayer.of({ name: 'Db', config: S.Struct({}) }).define<{
  find: (id: string) => string;
}>();
const Ask = AgentNetworkEvent.of('ask', S.Struct({}));
const Progress = AgentNetworkEvent.of('progress', S.Struct({ step: S.Number }));

const namesOf = (tools: { toJsonSchemas(): ReadonlyArray<{ name: string }> }): string[] =>
  tools.toJsonSchemas().map(({ name }) => name);

/** Runs `logic` as an agent with the tool `own`, the layer `Db` and the event `Progress`. */
const inAgent = async (
  logic: (ctx: {
    tools: Pick<AgentToolCollection<AnyToolDefinition>, 'with' | 'toTools' | 'toJsonSchemas'>;
    signal: AbortSignal;
  }) => Promise<void>,
): Promise<ReadonlyArray<unknown>> => {
  const emitted: unknown[] = [];
  await Agent.of('worker')
    .listensTo([Ask])
    .emits([Progress])
    .dependsOn([Db])
    .tools([named('own')])
    .logic(logic)
    .produce()
    .invoke({
      triggerEvent: Ask.makeBound({ runId: 'run-1', contextId: 'chat-1' }, {}),
      layers: { Db: { config: {}, find: (id) => `row ${id}` } },
      principal: { id: 'ada' },
      emit: (event) => emitted.push(event),
    });
  return emitted;
};

describe('tools.with', () => {
  test('adds tools and what sources return, in the order given', async () => {
    const later: ToolSource = async () => [named('b'), named('c')];
    let names: string[] = [];
    let own: string[] = [];

    await inAgent(async ({ tools }) => {
      names = namesOf(await tools.with([named('a'), later, () => [named('d')]]));
      own = namesOf(tools);
    });

    expect(names).toEqual(['own', 'a', 'b', 'c', 'd']);
    // The agent's own collection stays as it was.
    expect(own).toEqual(['own']);
  });

  test('a source gets the conversation, and who and what the run is for', async () => {
    const messages: ReadonlyArray<ModelMessage> = [{ role: 'user', content: 'Hi' }];
    let seen: ToolSourceContext | undefined;
    let runSignal: AbortSignal | undefined;

    await inAgent(async ({ tools, signal }) => {
      runSignal = signal;
      const source: ToolSource = (ctx) => {
        seen = ctx;
        return [];
      };
      await tools.with([source], { messages });
    });

    expect(seen).toMatchObject({
      messages,
      principal: { id: 'ada' },
      runId: 'run-1',
      contextId: 'chat-1',
    });
    expect(Object.keys(seen?.layers ?? {})).toEqual(['Db']);
    expect(seen?.signal).toBe(runSignal);
  });

  test('its tools use the layers and emit the events of the agent', async () => {
    const lookUp = Tool.of({ name: 'look_up', description: 'Looks a row up' })
      .input(S.Struct({ id: S.String }))
      .output(S.String)
      .dependsOn(Db)
      .emits([Progress])
      .define(({ input, layers, emit }) => {
        emit(Progress.make({ step: 1 }));
        return layers.Db.find(input.id);
      });
    let output: unknown;

    const emitted = await inAgent(async ({ tools }) => {
      const all = await tools.with([() => [lookUp]]);
      output = await all.toTools()[1]?.execute({ id: '7' });
    });

    expect(output).toBe('row 7');
    expect(emitted).toMatchObject([{ name: 'progress', payload: { step: 1 } }]);
  });

  test('refuses two tools with one name, wherever they come from', async () => {
    await inAgent(async ({ tools }) => {
      const twice = tools.with([() => [named('own')]]);
      await expect(twice).rejects.toBeInstanceOf(ToolDefinitionError);
      await expect(twice).rejects.toThrow(/two tools are named "own"/i);
      await expect(tools.with([named('a'), () => [named('a')]])).rejects.toThrow(
        /two tools are named "a"/i,
      );
    });
  });

  test('refuses a tool that needs a layer or emits an event the agent does not declare', async () => {
    const Mail = DependencyLayer.of({ name: 'Mail', config: S.Struct({}) }).define<object>();
    const Sent = AgentNetworkEvent.of('sent', S.Struct({}));
    const needsMail = Tool.of({ name: 'send', description: 'Sends a mail' })
      .input(S.Struct({}))
      .output(S.String)
      .dependsOn(Mail)
      .define(() => 'sent');
    const emitsSent = Tool.of({ name: 'send', description: 'Sends a mail' })
      .input(S.Struct({}))
      .output(S.String)
      .emits([Sent])
      .define(() => 'sent');

    await inAgent(async ({ tools }) => {
      await expect(tools.with([() => [needsMail]])).rejects.toThrow(
        'Tool "send" needs the layer "Mail": declare it on the agent with .dependsOn()',
      );
      await expect(tools.with([() => [emitsSent]])).rejects.toThrow(
        'Tool "send" emits "sent": declare it on the agent with .emits()',
      );
    });
  });

  test('refuses a tool that needs another layer of the same name', async () => {
    const OtherDb = DependencyLayer.of({ name: 'Db' }).define<{ query: () => string }>();
    const needs = (layer: typeof Db | typeof OtherDb) =>
      Tool.of({ name: 'search', description: 'Searches' })
        .dependsOn(layer)
        .define(() => 'x');
    expect.assertions(2);
    await inAgent(async ({ tools }) => {
      expect(namesOf(await tools.with([() => [needs(Db)]]))).toEqual(['own', 'search']);
      await expect(tools.with([() => [needs(OtherDb)]])).rejects.toThrow(
        'Tool "search" needs a layer "Db" that is not the one of the agent. Define a layer once',
      );
    });
  });

  test('fails with the error of a source', async () => {
    const down = new Error('server is down');

    await inAgent(async ({ tools }) => {
      await expect(tools.with([() => Promise.reject(down)])).rejects.toBe(down);
      await expect(
        tools.with([
          () => {
            throw down;
          },
        ]),
      ).rejects.toBe(down);
    });
  });

  test('works on a collection made by hand, which knows no run', async () => {
    let seen: ToolSourceContext | undefined;
    const collection = new AgentToolCollection([named('own')], {}, () => {});

    const all = await collection.with([
      (ctx) => {
        seen = ctx;
        return [named('late')];
      },
    ]);

    expect(namesOf(all)).toEqual(['own', 'late']);
    expect(seen).toMatchObject({ messages: [], principal: undefined, layers: {} });
    expect(seen?.runId).toEqual(expect.any(String));
    expect(seen?.contextId).toEqual(expect.any(String));
    expect(seen?.signal.aborted).toBe(false);
  });

  test('is typed inside the logic of an agent', () => {
    Agent.of('listener')
      .tools([named('own')])
      .logic(async ({ tools }) => {
        const all = await tools.with([() => [named('late')]]);
        expectTypeOf(all.toTools()).toEqualTypeOf(tools.toTools());
        expectTypeOf(tools.with)
          .parameter(0)
          .toEqualTypeOf<ReadonlyArray<AnyToolDefinition | ToolSource>>();
      });
  });
});

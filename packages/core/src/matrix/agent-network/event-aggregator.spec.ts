import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vitest } from 'vitest';
import { Agent, type AgentContext } from '../agent.js';
import { ContextFold, ContextFoldDefinitionError } from '../context/context-fold.js';
import type { FoldAccessors, FoldReader } from '../context/fold-reader.js';
import { DependencyLayer } from '../dependency-layer.js';
import { Tool } from '../tool.js';
import {
  type NetworkTracer,
  noopNetworkTracer,
  noopRunTraceScope,
} from '../tracing/network-tracer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { EventAggregator } from './event-aggregator.js';
import { createEventHistory, type EventHistory } from './history.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

describe('EventAggregator', () => {
  test('builds an ordinary agent that listens to the given events', () => {
    const MessageEvent = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const SummaryEvent = AgentNetworkEvent.of('summary', S.Struct({ summary: S.String }));

    const aggregator = EventAggregator.of('aggregator')
      .listensTo([MessageEvent])
      .emits([SummaryEvent])
      .mapToEmit(({ triggerEvent, emit }) => {
        emit(SummaryEvent.make({ summary: triggerEvent.payload.text }));
      });

    expect(aggregator).toBeInstanceOf(Agent);
    expect(aggregator.getListensTo()).toEqual(['message']);
  });

  test('emitWhen(false) prevents any emission', async () => {
    const MessageEvent = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const SummaryEvent = AgentNetworkEvent.of('summary', S.Struct({ summary: S.String }));

    const mapSpy = vitest.fn();
    const emitSpy = vitest.fn();

    const aggregator = EventAggregator.of('aggregator')
      .listensTo([MessageEvent])
      .emits([SummaryEvent])
      .emitWhen(() => false)
      .mapToEmit(({ triggerEvent, emit }) => {
        mapSpy(triggerEvent.payload.text);
        emit(SummaryEvent.make({ summary: triggerEvent.payload.text }));
      });

    await aggregator.invoke({
      triggerEvent: MessageEvent.makeBound(
        { runId: 'run-1', contextId: 'ctx-1' },
        { text: 'hello' },
      ),
      emit: emitSpy,
    });

    expect(mapSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  test('emitWhen and mapToEmit receive triggerEvent and history', async () => {
    const MessageEvent = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const SummaryEvent = AgentNetworkEvent.of('summary', S.Struct({ summary: S.String }));

    const emitSpy = vitest.fn();
    const emitWhenSpy = vitest.fn().mockReturnValue(true);
    const mapSpy = vitest.fn();
    const older = MessageEvent.makeBound({ runId: 'run-1', contextId: 'ctx-1' }, { text: 'older' });
    const history: EventHistory = {
      run: async () => [older],
      context: async () => ({ events: [older] }),
      latest: async () => undefined,
    };

    const aggregator = EventAggregator.of('aggregator')
      .listensTo([MessageEvent])
      .emits([SummaryEvent])
      .emitWhen(async ({ triggerEvent, history }) => {
        expectTypeOf(history).toEqualTypeOf<EventHistory>();
        emitWhenSpy(triggerEvent.payload.text, (await history.context()).events.length);
        return true;
      })
      .mapToEmit(async ({ triggerEvent, emit, history }) => {
        const runEvents = await history.run();
        mapSpy(runEvents.length);
        emit(SummaryEvent.make({ summary: `${triggerEvent.payload.text} (${runEvents.length})` }));
      });

    await aggregator.invoke({
      triggerEvent: MessageEvent.makeBound(
        { runId: 'run-1', contextId: 'ctx-1' },
        { text: 'hello' },
      ),
      emit: emitSpy,
      history,
    });

    expect(emitWhenSpy).toHaveBeenCalledWith('hello', 1);
    expect(mapSpy).toHaveBeenCalledWith(1);
    expect(emitSpy).toHaveBeenCalledWith({
      name: 'summary',
      payload: { summary: 'hello (1)' },
    });
  });

  test('outside a network the history is empty', async () => {
    const MessageEvent = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const seen = vitest.fn();
    const aggregator = EventAggregator.of('aggregator')
      .listensTo([MessageEvent])
      .mapToEmit(async ({ history }) => {
        seen(await history.run(), await history.context());
      });

    await aggregator.invoke({
      triggerEvent: MessageEvent.makeBound({ runId: 'r', contextId: 'c' }, { text: 'x' }),
    });

    expect(seen).toHaveBeenCalledWith([], { events: [] });
  });

  test('mapToEmit has typed triggerEvent and emit payload', () => {
    const MessageEvent = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const SummaryEvent = AgentNetworkEvent.of('summary', S.Struct({ summary: S.String }));

    EventAggregator.of('aggregator')
      .listensTo([MessageEvent])
      .emits([SummaryEvent])
      .mapToEmit(({ triggerEvent, emit }) => {
        expectTypeOf(triggerEvent.name).toEqualTypeOf<'message'>();
        expectTypeOf(emit).parameters.toEqualTypeOf<[ReturnType<typeof SummaryEvent.make>]>();

        emit(SummaryEvent.make({ summary: triggerEvent.payload.text }));
      });
  });

  describe('names', () => {
    const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
    const Noted = AgentNetworkEvent.of('noted', S.Struct({ n: S.Number }));
    const Summary = AgentNetworkEvent.of('summary', S.Struct({ text: S.String }));

    test('EventAggregator.of(name) starts a named aggregator, whose id is its name', async () => {
      const emit = vitest.fn();
      const aggregator = EventAggregator.of('summarizer')
        .listensTo([Asked])
        .listensTo([Noted])
        .emits([Summary])
        .emitWhen(({ triggerEvent }) => {
          expectTypeOf(triggerEvent.name).toEqualTypeOf<'asked' | 'noted'>();
          return triggerEvent.name === 'asked';
        })
        .mapToEmit(({ triggerEvent, emit }) => {
          emit(Summary.make({ text: triggerEvent.name }));
        });
      const meta = { runId: 'r', contextId: 'c' };

      await aggregator.invoke({ triggerEvent: Asked.makeBound(meta, { text: 'x' }), emit });
      await aggregator.invoke({ triggerEvent: Noted.makeBound(meta, { n: 1 }), emit });

      expect(aggregator.getId()).toBe('summarizer');
      expect(aggregator.getName()).toBe('summarizer');
      expect(aggregator.getListensTo()).toEqual(['asked', 'noted']);
      expect(emit.mock.calls).toEqual([[{ name: 'summary', payload: { text: 'asked' } }]]);
    });

    test('refuses an invalid name, naming it and the rule', () => {
      expect(() => EventAggregator.of('two words')).toThrow(
        'EventAggregator.of: name must match ^[a-zA-Z0-9_-]{1,64}$ (letters, digits, underscores and dashes), got "two words"',
      );
      // @ts-expect-error - the name is required
      expect(() => EventAggregator.of()).toThrow('EventAggregator.of: name must match');
    });

    test('an invalid emit names the aggregator', async () => {
      const aggregator = EventAggregator.of('summarizer')
        .listensTo([Asked])
        .mapToEmit(({ emit }) => emit({ name: 'nope', payload: {} } as never));

      await expect(
        aggregator.invoke({
          triggerEvent: Asked.makeBound({ runId: 'r', contextId: 'c' }, { text: 'x' }),
        }),
      ).rejects.toMatchObject({ agentId: 'summarizer' });
    });
  });

  describe("emitWhen and mapToEmit get any agent's context", () => {
    const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
    const Summary = AgentNetworkEvent.of('summary', S.Struct({ text: S.String }));
    const Model = DependencyLayer.of({ name: 'Model' }).define<{ id: string }>();
    const shout = Tool.of({ name: 'shout', description: 'Upper case' })
      .input(S.Struct({ text: S.String }))
      .output(S.String)
      .define(({ input }) => input.text.toUpperCase());

    test('layers, tools, signal, principal and usage reports', async () => {
      const reportUsage = vitest.fn();
      const emit = vitest.fn();
      const { signal } = new AbortController();
      const collector = EventAggregator.of('collector')
        .listensTo([Asked])
        .emits([Summary])
        .dependsOn(Model)
        .tools(shout)
        .emitWhen(({ layers, principal }) => layers.Model.id === 'small' && principal?.id === 'eve')
        .mapToEmit(async ({ triggerEvent, tools, layers, emit, reportUsage, ...ctx }) => {
          expect(ctx.signal).toBe(signal);
          reportUsage({ model: layers.Model.id, inputTokens: 1 });
          const text = await tools.toTools()[0]?.execute(triggerEvent.payload);
          emit(Summary.make({ text: String(text) }));
        });

      await collector.invoke({
        triggerEvent: Asked.makeBound({}, { text: 'hi' }),
        layers: { Model: Model.make({ id: 'small' }) },
        principal: { id: 'eve' },
        signal,
        reportUsage,
        emit,
      });

      expect(collector.getDependencyLayers()).toEqual([Model]);
      expect(collector.getTools()).toEqual([shout]);
      expect(reportUsage).toHaveBeenCalledWith({ model: 'small', inputTokens: 1 });
      expect(emit).toHaveBeenCalledWith({ name: 'summary', payload: { text: 'HI' } });
    });

    test('types: the context is the AgentContext of the declared events, layers and tools', () => {
      EventAggregator.of('collector')
        .listensTo([Asked])
        .dependsOn(Model)
        .mapToEmit((ctx) => {
          expectTypeOf<keyof typeof ctx>().toEqualTypeOf<keyof AgentContext<unknown>>();
          expectTypeOf(ctx.layers.Model.id).toEqualTypeOf<string>();
        });
    });
  });

  describe('joins several events into one', () => {
    const Start = AgentNetworkEvent.of('start', S.Struct({}));
    const PartDone = AgentNetworkEvent.of('part-done', S.Struct({ part: S.Number }));
    const AllDone = AgentNetworkEvent.of('all-done', S.Struct({ parts: S.Array(S.Number) }));

    // The example of `EventAggregator`.
    const collector = EventAggregator.of('collector')
      .listensTo([PartDone])
      .emits([AllDone])
      .emitWhen(async ({ history, triggerEvent }) => {
        const parts = (await history.run()).filter(PartDone.is);
        return parts[2]?.meta.eventId === triggerEvent.meta.eventId;
      })
      .mapToEmit(async ({ history, emit }) => {
        const parts = (await history.run()).filter(PartDone.is);
        emit(AllDone.make({ parts: parts.map((event) => event.payload.part) }));
      });

    /** A store that takes so long to read a run that all parts are in it by then. */
    const slowStore = (): AgentNetworkStore => {
      const inner = createInMemoryNetworkStore();
      let parts = 0;
      let allStored = () => {};
      const stored = new Promise<void>((resolve) => {
        allStored = resolve;
      });
      return {
        ...inner,
        append: async (...args) => {
          await inner.append(...args);
          parts += args[1].name === PartDone.name ? 1 : 0;
          if (parts === 3) allStored();
        },
        readRun: async (...args) => {
          await stored;
          return inner.readRun(...args);
        },
      };
    };

    test.each([
      ['in memory', createInMemoryNetworkStore],
      ['slow', slowStore],
    ])('once, with a store that is %s', async (_, createStore) => {
      const splitter = Agent.of('splitter')
        .listensTo([Start])
        .emits([PartDone])
        .logic(({ emit }) => {
          for (const part of [1, 2, 3]) emit(PartDone.make({ part }));
        });
      let handled = 0;
      const ofCollector = new Set<unknown>();
      const networkTracer: NetworkTracer = {
        ...noopNetworkTracer,
        onAgentInvokeStart: async ({ agentId, trigger }) => {
          const scope = noopRunTraceScope(trigger.meta);
          if (agentId === collector.getId()) ofCollector.add(scope);
          return scope;
        },
        onAgentInvokeEnd: async (scope) => {
          if (ofCollector.has(scope)) handled++;
        },
      };
      const app = await AgentNetwork.setup(
        ({ mainChannel, registerAgent }) => {
          for (const agent of [splitter, collector]) {
            registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
          }
        },
        { store: createStore(), networkTracer },
      ).start();

      const { contextId } = await app.start(Start.make({}));
      await vitest.waitFor(() => expect(handled).toBe(3));
      const { events } = await app.history({ contextId }).context({ events: [AllDone] });
      await app.stop();

      expect(events.map((event) => event.payload.parts)).toEqual([[1, 2, 3]]);
    });
  });

  describe('folds', () => {
    const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
    const Summary = AgentNetworkEvent.of('summary', S.Struct({ count: S.Number }));
    const Messages = ContextFold.of('messages')
      .initial((): readonly string[] => [])
      .on(Message, (texts, { payload }) => [...texts, payload.text]);
    const Count = ContextFold.of('count')
      .initial(() => 0)
      .on(Message, (count) => count + 1);
    const meta = { runId: 'run-1', contextId: 'ctx-1' };

    test('emitWhen and mapToEmit read ctx.folds over the invocation history', async () => {
      const store = createInMemoryNetworkStore();
      const key = { namespace: 'anonymous', contextId: 'ctx-1' };
      const trigger = Message.makeBound(meta, { text: 'b' });
      await store.append(key, Message.makeBound(meta, { text: 'a' }));
      await store.append(key, trigger);
      const emit = vitest.fn();
      const seen: unknown[] = [];

      const aggregator = EventAggregator.of('aggregator')
        .listensTo([Message])
        .folds([Messages])
        .emits([Summary])
        .folds([Count])
        .emitWhen(async ({ folds }) => {
          seen.push(await folds.messages());
          return (await folds.count()) >= 2;
        })
        .mapToEmit(async ({ folds, emit }) => {
          emit(Summary.make({ count: await folds.count() }));
        });

      await aggregator.invoke({
        triggerEvent: trigger,
        emit,
        history: createEventHistory(store, meta),
      });

      expect(seen).toEqual([['a', 'b']]);
      expect(emit).toHaveBeenCalledWith({ name: 'summary', payload: { count: 2 } });
      expect(aggregator.getFolds()).toEqual([Messages, Count]);
    });

    test('outside a network the folds read their initial state', async () => {
      const seen = vitest.fn();
      const aggregator = EventAggregator.of('aggregator')
        .listensTo([Message])
        .folds([Messages, Count])
        .mapToEmit(async ({ folds }) => {
          seen(await folds.messages(), await folds.count());
        });

      await aggregator.invoke({ triggerEvent: Message.makeBound(meta, { text: 'x' }) });

      expect(seen).toHaveBeenCalledWith([], 0);
    });

    test('a network passes its own reader', async () => {
      const foldReader = vitest.fn<FoldReader>(async () => 42);
      const seen = vitest.fn();
      const aggregator = EventAggregator.of('aggregator')
        .listensTo([Message])
        .folds([Count])
        .mapToEmit(async ({ folds }) => {
          seen(await folds.count());
        });

      await aggregator.invoke({ triggerEvent: Message.makeBound(meta, { text: 'x' }), foldReader });

      expect(seen).toHaveBeenCalledWith(42);
      expect(foldReader).toHaveBeenCalledWith(Count);
    });

    test('aggregators without folds get an empty ctx.folds', async () => {
      const seen = vitest.fn();
      const aggregator = EventAggregator.of('aggregator')
        .listensTo([Message])
        .mapToEmit(({ folds }) => {
          seen(folds);
        });

      await aggregator.invoke({ triggerEvent: Message.makeBound(meta, { text: 'x' }) });

      expect(seen).toHaveBeenCalledWith({});
      expect(aggregator.getFolds()).toEqual([]);
    });

    test('a name used twice throws; so does a fold without events', () => {
      const Empty = ContextFold.of('empty').initial(() => 0);

      expect(() =>
        EventAggregator.of('aggregator')
          .listensTo([Message])
          .folds([Messages])
          // @ts-expect-error - "messages" was added by the previous call
          .folds([Messages]),
      ).toThrow('AgentBuilder.folds: two folds are named "messages"');
      expect(() => EventAggregator.of('aggregator-2').listensTo([Message]).folds([Empty])).toThrow(
        ContextFoldDefinitionError,
      );
    });

    test('types: ctx.folds in emitWhen and mapToEmit', () => {
      EventAggregator.of('aggregator')
        .listensTo([Message])
        .emits([Summary])
        .folds([Messages, Count])
        .emitWhen(({ folds, triggerEvent }) => {
          expectTypeOf(triggerEvent.name).toEqualTypeOf<'message'>();
          expectTypeOf(folds.messages).returns.resolves.toEqualTypeOf<readonly string[]>();
          expectTypeOf(folds.count).returns.resolves.toEqualTypeOf<number>();
          // @ts-expect-error - no source is named "chat"
          folds.chat;
          return true;
        })
        .mapToEmit(({ folds, emit }) => {
          expectTypeOf(folds).toEqualTypeOf<FoldAccessors<typeof Messages | typeof Count>>();
          expectTypeOf(emit).parameters.toEqualTypeOf<[ReturnType<typeof Summary.make>]>();
        });

      EventAggregator.of('aggregator-2')
        .listensTo([Message])
        .mapToEmit(({ folds }) => {
          expectTypeOf(folds).toEqualTypeOf<Record<never, never>>();
        });
    });
  });
});

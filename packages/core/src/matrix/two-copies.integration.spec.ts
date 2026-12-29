// @vitest-environment node
/**
 * Two copies of core in one app: a route that is ESM and a network that is CommonJS each load their
 * own. A class of the one is no class of the other, so errors and folds are known by their `_tag`.
 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../testing/scripted-model.js';
import { agentFailureOutcome } from './agent-network/run-lifecycle.js';
import * as here from './index.js';

const {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  createInMemoryNetworkStore,
  registerSSEStream,
  S,
  subAgentTool,
  Tool,
} = here;

let there: typeof here;
beforeAll(async () => {
  vi.resetModules();
  there = await import('./index.js');
});

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const network = AgentNetwork.setup(
  ({ mainChannel, proxy, registerAgent, endsOn }) => {
    mainChannel.proxy(proxy.sse());
    registerAgent(
      Agent.of('answers')
        .listensTo([Ask])
        .emits([Answer])
        .logic(async ({ triggerEvent, emit, signal }) => {
          const { text } = triggerEvent.payload;
          if (text === 'wait') await new Promise((done) => signal.addEventListener('abort', done));
          emit(Answer.make({ text }));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(mainChannel);
    endsOn(Answer);
  },
  { whenBusy: 'reject' },
);

const apps: here.RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});
const started = async () => {
  const app = await network.start();
  apps.push(app);
  return app;
};

/** Asks in a network of the first copy that has a store, and says which steps that has noted. */
const stepsNotedBy = async (agent: here.AnyAgent): Promise<readonly string[]> => {
  const store = createInMemoryNetworkStore({ durable: true });
  const note = vi.spyOn(store.runs as here.RunLedger, 'note');
  const app = await AgentNetwork.setup(
    ({ mainChannel, registerAgent, endsOn }) => {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      endsOn(Answer);
    },
    { name: 'shop', store },
  ).start();
  apps.push(app);
  await app.run(Ask.make({ text: 'a' }), { until: Answer });
  return note.mock.calls.flatMap(([, , value]) => {
    const { key } = (value ?? {}) as { readonly key?: string };
    return key === undefined ? [] : [key];
  });
};

const JSON_TYPE = { 'content-type': 'application/json' };
const ask = (body: object, headers: Record<string, string> = {}) =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { ...JSON_TYPE, ...headers },
    body: JSON.stringify(body),
  });

/** What a browser sends when its user opens a link of another site. */
const LINK = 'http://test/api?text=a';
const OPENED = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };

test('there are two', () => {
  expect(there.ExposeAuthError).not.toBe(here.ExposeAuthError);
  expect(new here.ExposeAuthError('no')).not.toBeInstanceOf(there.ExposeAuthError);
});

describe('an endpoint of the one and an app of the other', () => {
  const stream = registerSSEStream({
    triggerEvents: [Ask],
    auth: ({ request }) => ({ allowed: !request?.headers.has('x-stranger') }),
    maxBodyBytes: 100,
  });
  const inConversation = { requestToContextId: () => 'one' };

  test.each([
    ['who may not', ask({ text: 'a' }, { 'x-stranger': 'yes' }), 401, 'Unauthorized'],
    ['what does not fit', ask({ text: 1 }), 400, 'invalid_request'],
    ['a run that is not there', ask({ text: 'a' }, { 'last-event-id': 'x' }), 404, 'run_not_found'],
    ['too much', ask({ text: 'a'.repeat(200) }), 413, 'payload_too_large'],
    ['another origin', new Request(LINK, { headers: OPENED }), 403, 'cross_origin'],
  ])('answer a request with its status: %s', async (_, request, status, text) => {
    const api = (await started()).expose(stream);
    const response = await there.FetchEndpoint.from(api).handler()(request);
    expect([response.status, await response.text()]).toEqual([
      status,
      expect.stringContaining(text),
    ]);
  });

  test('answer that a conversation is busy, and that the app has stopped', async () => {
    const app = await started();
    const route = there.FetchEndpoint.from(app.expose(stream), inConversation).handler();
    const waiting = await route(ask({ text: 'wait' }));
    expect(waiting.status).toBe(200);
    expect((await route(ask({ text: 'a' }))).status).toBe(409);
    await waiting.body?.cancel();
    await app.stop();
    expect((await route(ask({ text: 'a' }))).status).toBe(503);
  });

  test('answer that a run needs a stream of its own, or an app', async () => {
    const route = there.FetchEndpoint.from(network.expose(stream)).handler();
    const response = await route(ask({ text: 'a' }, { accept: 'application/json' }));
    expect(response.status).toBe(406);
  });

  test('answer an Express request in the same way', async () => {
    const api = (await started()).expose(stream);
    const response = {
      status: vi.fn().mockReturnThis(),
      setHeader: vi.fn(),
      send: vi.fn(),
      json: vi.fn(),
      end: vi.fn(),
      on: vi.fn(),
      write: vi.fn(),
    };
    const request = { method: 'POST', headers: { ...JSON_TYPE }, body: { text: 1 }, on: vi.fn() };
    const next = vi.fn();
    await there.ExpressEndpoint.from(api).handler()(request as never, response as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(400);
  });

  test('take an event of the other, and say what does not fit in it', async () => {
    const Order = there.AgentNetworkEvent.of('ask', there.S.Struct({ text: there.S.String }));
    const api = (await started()).expose(
      registerSSEStream({
        onRequest: ({ payload, emitStartEvent }) =>
          emitStartEvent({ event: Order.fromJson(payload) }),
      }),
    );
    const route = there.FetchEndpoint.from(api).handler();
    expect(await (await route(ask({ text: 'a' }))).text()).toContain('event: answer');
    const refused = await route(ask({ text: 1 }));
    expect([refused.status, await refused.json()]).toEqual([
      400,
      { error: 'invalid_request', issues: [expect.objectContaining({ path: 'text' })] },
    ]);
  });
});

describe('a tool of the one and an agent of the other', () => {
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval(({ amount }) => amount > 100)
    .define(() => 'done');

  test.each([
    ['invalid_input', () => new here.ToolInputError('refund', [])],
    ['execution_error', () => new here.ToolExecutionError('refund', new Error('closed'))],
    ['timeout', () => new here.ToolTimeoutError('refund', 5)],
    ['invalid_output', () => new here.ToolOutputError('refund', [])],
  ])('tell the model what failed: %s', (kind, error) => {
    expect(there.toToolModelError(error())).toMatchObject({ kind });
  });

  test('store the steps of `once`, of the agent and of the tool', async () => {
    const pay = (copy: typeof here) =>
      copy.Tool.of({ name: 'pay', description: 'Pays' })
        .input(S.Struct({}))
        .output(S.String)
        .define(({ once }) => once('pay', () => 'paid'));
    const seller = (copy: typeof here, tool: ReturnType<typeof pay>) =>
      copy.Agent.of('seller')
        .listensTo([Ask])
        .emits([Answer])
        .tools([tool])
        .logic(async ({ once, tools, emit }) => {
          const text = await once('ship', () => 'shipped');
          await tools.get(tool).execute({});
          emit(Answer.make({ text }));
        })
        .produce({});
    expect(await stepsNotedBy(seller(there, pay(there)))).toEqual(['ship', 'pay']);
    expect(await stepsNotedBy(seller(here, pay(there)))).toEqual(['ship', 'pay']);
    expect(await stepsNotedBy(seller(there, pay(here)))).toEqual(['ship', 'pay']);
  });

  test('say in code that a person has to approve a call', async () => {
    const source = there.codeTool({
      tools: [refund],
      run: (_code, { call }) => call('refund', { amount: 500 }),
    });
    const said = vi.fn();
    await there.Agent.of('code')
      .logic(async ({ tools }) => {
        const [runCode] = (await tools.with([source])).toTools();
        said(await runCode?.executeForModel({ code: '' }));
      })
      .invoke();
    expect(said).toHaveBeenCalledWith({
      ok: false,
      error: expect.objectContaining({
        message: expect.stringContaining('a person has to approve it, and code cannot ask'),
      }),
    });
  });

  test('have a sub-agent work in the background, and tell of its answer', async () => {
    const research = subAgentTool('research', {
      description: 'Looks into a question',
      model: scriptedModel(['Whales are mammals.']),
      background: true,
    });
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'research', input: { task: 'Whales?' } }] },
      'It is on its way.',
      'Here it is.',
    ]);
    const support = there.LoopAgent.of('support', { model, tools: [research] });
    const app = await there.LoopAgent.network(support).start();
    apps.push(app as unknown as here.RunningNetwork);
    const scope = { contextId: 'chat' };
    await app.run(there.UserMessage.make({ text: 'Whales?' }), {
      until: there.AssistantMessage,
      ...scope,
    });
    const said = async () => {
      const { events } = await app.history(scope).context();
      return events.flatMap(({ name, payload }) =>
        name === 'chat.assistant-message' ? [(payload as { text: string }).text] : [],
      );
    };
    await vi.waitFor(async () => {
      expect(await said()).toEqual(['It is on its way.', 'Here it is.']);
    });
  });

  test('say how the run of a sub-agent ended', async () => {
    const research = there.subAgentTool('research', {
      description: 'Looks into a question',
      model: { stream: vi.fn() } as never,
    });
    const ended = new here.RunEndedError(
      'child',
      agentFailureOutcome('research', new Error('library closed')),
      ['assistant-message'],
    );
    const bound = research.bind({ layers: {}, run: () => Promise.reject(ended) });
    const told = await bound.executeForModel({ task: 'Look' });
    expect(told).toMatchObject({ ok: false, error: { kind: 'execution_error' } });
    expect(told).not.toMatchObject({
      error: { message: expect.stringContaining('Run ended without') },
    });
  });
});

test('a run that failed for one of the other copy names the failure it goes back to', () => {
  const child = new here.RunEndedError(
    'child',
    agentFailureOutcome('writer', new Error('library closed')),
    ['done'],
  );
  const parent = new there.RunEndedError('run', agentFailureOutcome('editor', child), ['done']);
  expect(parent.message).toBe(
    'Run ended without "done": it failed (agent-error) in a run begun in it: ' +
      'agent "writer": library closed',
  );
});

describe('a fold of the one', () => {
  const Asked = here.ContextFold.of('asked', { state: S.Finite })
    .initial(() => 0)
    .on(Ask, (count) => count + 1);
  const Log = here.SegmentedFold.of('log', {
    data: S.Struct({ kind: S.Literal('ask'), text: S.String }),
    tag: 'kind',
  }).open(Ask, ({ meta, payload }) => ({
    id: `${meta.eventId}`,
    data: { kind: 'ask', text: payload.text },
  }));

  test('is read by an agent of the other, and shown by a view of it', async () => {
    const app = await started();
    for (const text of ['a', 'b', 'c']) {
      await app.run(Ask.make({ text }), { until: Answer, contextId: 'folded' });
    }
    const { ContextStrategy, ContextView } = there;
    const view = ContextView.of(Log, {
      count: () => 1,
      strategies: [
        ContextStrategy.dropOldest({ keepFrom: ContextStrategy.fromNewest(Log, 'ask') }),
      ],
    });
    const read = vi.fn();
    await there.Agent.of('reader')
      .folds([Asked, Log])
      .logic(async ({ folds }) => {
        const { state } = view(await folds.log(), { budget: 1 });
        read(
          await folds.asked(),
          state.segments.map(({ data }) => data.text),
        );
      })
      .invoke({ history: app.history({ contextId: 'folded' }) as here.EventHistory });
    expect(read).toHaveBeenCalledWith(3, ['c']);
  });

  test('is still told from what is no fold', () => {
    const folds = (...given: unknown[]) => there.Agent.of('reader').folds(given as never);
    const unfinished = here.ContextFold.of('unfinished', { state: S.Finite });
    expect(() => folds(unfinished)).toThrow('missing initial()');
    expect(() => folds({ name: 'other' })).toThrow('"other" is not a fold');
    expect(() => folds(here.ContextView.of(Log))).toThrow('a view of fold "log"');
  });
});

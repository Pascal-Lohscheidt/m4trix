/** Tools of a loop agent that begin runs: its own, those behind `toolSearch`, and those code calls. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { type ChildStartedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { AssistantMessage, UserMessage } from '../chat/events.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentTools } from './options.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);

const Research = AgentNetworkEvent.of('research', S.Struct({ topic: S.String }));
const Report = AgentNetworkEvent.of('report', S.Struct({ text: S.String }));

/** Waits for a run, and starts one that nobody waits for. */
const delegate = Tool.of({ name: 'delegate', description: 'Has a topic researched' })
  .input(S.Struct({ topic: S.String }))
  .output(S.String)
  .emits([Research])
  .define(async ({ input, run, start }) => {
    await start(Research.make({ topic: 'aside' }), { until: Report });
    return (await run(Research.make(input), { until: Report })).text;
  });

/** A source's tools may only emit what the agent declares, as it does with a tool of its own. */
const declares = Tool.of({ name: 'declares', description: 'Never called' })
  .input(S.Struct({}))
  .output(S.String)
  .emits([Research])
  .define(() => 'nothing');

const chatWith = async (tools: LoopAgentTools, call: { toolName: string; input: unknown }) => {
  const turns: ScriptedTurn[] = [{ toolCalls: [{ ...call, toolCallId: 'call' }] }, 'Done.'];
  const model = strictModel(turns);
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(LoopAgent.of('support', { model, tools }))
      .subscribe(mainChannel)
      .publishTo(mainChannel);
    registerAgent(
      Agent.of('researcher')
        .listensTo([Research])
        .emits([Report])
        .logic(async ({ triggerEvent, emit }) =>
          emit(Report.make({ text: `about ${triggerEvent.payload.topic}` })),
        ),
    )
      .subscribe(mainChannel)
      .publishTo(mainChannel);
    endsOn(AssistantMessage);
  });
  return { model, chat: await open(network) };
};

describe('a tool that begins runs', () => {
  test.each<[string, LoopAgentTools, { toolName: string; input: unknown }]>([
    ['of the agent', [delegate], { toolName: 'delegate', input: { topic: 'cats' } }],
    [
      'behind toolSearch',
      [declares, toolSearch({ tools: [delegate] })],
      { toolName: 'call_tool', input: { name: 'delegate', input: { topic: 'cats' } } },
    ],
    [
      'called from code',
      [
        declares,
        codeTool({ tools: [delegate], run: (_, { call }) => call('delegate', { topic: 'cats' }) }),
      ],
      { toolName: 'run_code', input: { code: '…' } },
    ],
  ])('%s: they are runs of the turn it is called in', async (_, tools, call) => {
    const { model, chat } = await chatWith(tools, call);
    const run = await chat.send(UserMessage.make({ text: 'Go' }));

    expect(run.outcome.status).toBe('completed');
    expect(resultsIn(model.requests[1])).toEqual({ call: 'about cats' });
    const started = run.events.filter(({ name }) => name === RunLifecycleEvent.childStarted);
    expect(started.map(({ payload }) => payload as ChildStartedPayload)).toEqual([
      expect.objectContaining({ event: 'research', agent: 'support' }),
      expect.objectContaining({ event: 'research', agent: 'support' }),
    ]);
  });
});

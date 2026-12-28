// #region fold
import { AgentNetworkEvent, S, SegmentedFold } from '@m4trix/core';

const ToolCall = S.Struct({ id: S.String, name: S.String, arguments: S.String });
type ToolCall = typeof ToolCall.Type;

export const Prompt = AgentNetworkEvent.of('prompt', S.Struct({ text: S.String }));
export const ModelStep = AgentNetworkEvent.of(
  'model-step',
  S.Struct({ stepId: S.String, text: S.String, toolCalls: S.Array(ToolCall) }),
);
export const ToolResult = AgentNetworkEvent.of(
  'tool-result',
  S.Struct({ stepId: S.String, callId: S.String, output: S.String }),
);
export const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

/** One segment: a prompt, a step of the model with the results of its tools, or a reply. */
const Entry = S.Union([
  S.Struct({ kind: S.Literal('user'), text: S.String }),
  S.Struct({
    kind: S.Literal('step'),
    text: S.String,
    toolCalls: S.Array(ToolCall),
    results: S.Array(S.Struct({ callId: S.String, output: S.String })),
  }),
  S.Struct({ kind: S.Literal('reply'), text: S.String }),
]);
type Entry = typeof Entry.Type;

export const Conversation = SegmentedFold.of('conversation', {
  data: Entry,
  summary: S.String, // what a compaction writes in place of older segments
  tag: 'kind',
})
  .open(Prompt, ({ meta, payload }) => ({
    id: `prompt:${meta.runId}`,
    data: { kind: 'user', text: payload.text },
  }))
  .open(ModelStep, ({ payload }) => ({
    id: payload.stepId,
    data: { kind: 'step', text: payload.text, toolCalls: payload.toolCalls, results: [] },
  }))
  .attach(ToolResult, {
    kind: 'step',
    to: ({ payload }) => payload.stepId,
    onMissing: 'ignore', // the result of a step that is in the summary by now
    update: (step, { payload }) => ({
      ...step,
      results: [...step.results, { callId: payload.callId, output: payload.output }],
    }),
  })
  .open(Reply, ({ meta, payload }) => ({
    id: `reply:${meta.runId}`,
    data: { kind: 'reply', text: payload.text },
  }));
// #endregion fold

// #region view
import { ContextStrategy, ContextView } from '@m4trix/core';

const shorten = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}… [cut]` : text);

export const ChatView = ContextView.of(Conversation, {
  strategies: [
    // First shorten the tool outputs of all but the newest four segments …
    ContextStrategy.elide({
      keepNewest: 4,
      map: (data) =>
        data.kind === 'step'
          ? { ...data, results: data.results.map((r) => ({ ...r, output: shorten(r.output) })) }
          : data,
    }),
    // … then leave out whole segments, oldest first, but none of the current turn.
    ContextStrategy.dropOldest({ keepFrom: ContextStrategy.fromNewest(Conversation, 'user') }),
  ],
});
// #endregion view

// #region messages
import type { FoldReadStateOf } from '@m4trix/core';

type Message =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'assistant'; content: string; tool_calls: ReadonlyArray<ToolCall> }
  | { role: 'tool'; tool_call_id: string; content: string };

export function toMessages(state: FoldReadStateOf<typeof Conversation>): Message[] {
  const messages: Message[] = [];
  if (state.summary !== undefined) {
    messages.push({ role: 'system', content: `Earlier in this conversation: ${state.summary}` });
  }
  for (const { data } of state.segments) {
    if (data.kind === 'user') messages.push({ role: 'user', content: data.text });
    else if (data.kind === 'reply') messages.push({ role: 'assistant', content: data.text });
    else {
      messages.push({ role: 'assistant', content: data.text, tool_calls: data.toolCalls });
      for (const { id } of data.toolCalls) {
        const result = data.results.find((r) => r.callId === id);
        const content = result?.output ?? 'No result: the turn was interrupted.';
        messages.push({ role: 'tool', tool_call_id: id, content });
      }
    }
  }
  return messages;
}
// #endregion messages

// #region chunks
import type { Segment } from '@m4trix/core';

/** Cuts `segments` into runs of at most `tokens` each. */
function chunksOf(segments: ReadonlyArray<Segment<Entry>>, tokens: number): Segment<Entry>[][] {
  const chunks: Segment<Entry>[][] = [];
  let room = 0;
  for (const segment of segments) {
    const size = ChatView.count(segment);
    if (size > room || chunks.length === 0) {
      chunks.push([]);
      room = tokens;
    }
    chunks.at(-1)?.push(segment);
    room -= size;
  }
  return chunks;
}
// #endregion chunks

// #region agent
import { Agent, DependencyLayer } from '@m4trix/core';

const BUDGET = 30_000; // tokens of a request

export const Llm = DependencyLayer.of({ name: 'Llm' }).define<{
  complete(
    messages: Message[],
    signal: AbortSignal,
  ): Promise<{ text: string; toolCalls: ToolCall[] }>;
  summarize(messages: Message[], signal: AbortSignal): Promise<string>;
}>();

const ToolsDone = AgentNetworkEvent.of('tools-done', S.Struct({ stepId: S.String }));

/** Calls the model once: for a prompt, and again when its tools are done. */
export const model = Agent.of('model')
  .listensTo([Prompt, ToolsDone])
  .emits([ModelStep, Reply])
  .dependsOn(Llm)
  .folds([Conversation])
  .logic(async ({ folds, emit, layers, signal }) => {
    const { state } = await folds.conversation.compact({
      view: ChatView,
      budget: BUDGET,
      keepTokens: BUDGET / 2, // the newest segments that fit stay as they are
      keepFrom: ContextStrategy.newest(), // and the newest one in any case
      summarize: async ({ summary, older }) => {
        let next = summary;
        for (const segments of chunksOf(older, BUDGET)) {
          next = await layers.Llm.summarize(toMessages({ summary: next, segments }), signal);
        }
        return next ?? '';
      },
    });
    const chat = ChatView(state, { budget: BUDGET });
    const { text, toolCalls } = await layers.Llm.complete(toMessages(chat.state), signal);
    if (toolCalls.length === 0) emit(Reply.make({ text }));
    else emit(ModelStep.make({ stepId: crypto.randomUUID(), text, toolCalls }));
  });
// #endregion agent

// #region network
import { AgentNetwork } from '@m4trix/core';

/** Your tools, e.g. a switch over `call.name`. */
declare function runTool(call: ToolCall): Promise<string>;

const tools = Agent.of('tools')
  .listensTo([ModelStep])
  .emits([ToolResult, ToolsDone])
  .logic(async ({ triggerEvent, emit }) => {
    const { stepId, toolCalls } = triggerEvent.payload;
    for (const call of toolCalls) {
      emit(ToolResult.make({ stepId, callId: call.id, output: await runTool(call) }));
    }
    emit(ToolsDone.make({ stepId })); // published after the results: the model sees them all
  });

export const network = AgentNetwork.dependsOn(Llm).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    for (const agent of [model, tools]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel).publishTo(client);
    }
    endsOn(Reply);
  },
);
// #endregion network

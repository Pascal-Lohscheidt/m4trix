import { Agent, AgentNetworkEvent, ContextFold, DependencyLayer, S } from '@m4trix/core';

const Prompt = AgentNetworkEvent.of('prompt', S.Struct({ text: S.String }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

const Turn = S.Struct({ role: S.Literals(['user', 'assistant']), text: S.String });
type Turn = typeof Turn.Type;

const Llm = DependencyLayer.of({ name: 'Llm' }).define<{
  reply(chat: typeof Chat.Type): Promise<string>;
  summarize(summary: string | undefined, turns: ReadonlyArray<Turn>): Promise<string>;
}>();

// #region compact
const Chat = S.Struct({ summary: S.optional(S.String), turns: S.Array(Turn) });

const Conversation = ContextFold.of('conversation', { state: Chat })
  .initial(() => ({ turns: [] }))
  .on(Prompt, ({ summary, turns }, { payload }) => ({
    summary,
    turns: [...turns, { role: 'user', text: payload.text }],
  }))
  .on(Reply, ({ summary, turns }, { payload }) => ({
    summary,
    turns: [...turns, { role: 'assistant', text: payload.text }],
  }));

const assistant = Agent.of('assistant')
  .listensTo([Prompt])
  .emits([Reply])
  .dependsOn(Llm)
  .folds([Conversation])
  .logic(async ({ folds, layers, emit }) => {
    let chat = await folds.conversation();
    if (chat.turns.length > 20) {
      chat = await folds.conversation.compact(async ({ summary, turns }) => ({
        summary: await layers.Llm.summarize(summary, turns.slice(0, -4)),
        turns: turns.slice(-4),
      }));
    }
    emit(Reply.make({ text: await layers.Llm.reply(chat) }));
  });
// #endregion compact

export { assistant, Conversation, Llm, Prompt, Reply };

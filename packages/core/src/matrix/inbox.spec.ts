import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { scriptedModel } from '../testing/scripted-model.js';
import { Agent } from './agent.js';
import type { EventEnvelope } from './agent-builder.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { type AgentInbox, inboxFrom } from './inbox.js';
import type { ModelMessage } from './model/chat-model.js';
import { completeModel } from './model/complete.js';

const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
const Result = AgentNetworkEvent.of('result', S.Struct({ value: S.Number }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const meta = { runId: 'run', contextId: 'chat' };
const message = (text: string) => ({ ...Message.make({ text }), meta });
const result = (value: number) => ({ ...Result.make({ value }), meta });

describe('the types of ctx.inbox', () => {
  test('are those of the events that the agent listens to', () => {
    Agent.of('typed')
      .listensTo([Message, Result])
      .logic(async ({ inbox, triggerEvent }) => {
        expectTypeOf(inbox).toEqualTypeOf<AgentInbox<typeof triggerEvent>>();
        const all = inbox.take();
        expectTypeOf(all).toEqualTypeOf<
          Array<EventEnvelope<typeof Message> | EventEnvelope<typeof Result>>
        >();
        for (const event of all) {
          if (event.name === 'result') expectTypeOf(event.payload.value).toBeNumber();
          else expectTypeOf(event.payload.text).toBeString();
          expectTypeOf(event.meta.runId).toBeString();
        }

        const messages = inbox.take([Message]);
        expectTypeOf(messages).toEqualTypeOf<Array<EventEnvelope<typeof Message>>>();
        for (const event of inbox.take([Message, Result])) {
          if (event.name === 'message') expectTypeOf(event.payload.text).toBeString();
          else expectTypeOf(event.payload.value).toBeNumber();
        }
        expectTypeOf(inbox.has()).toBeBoolean();
        expectTypeOf(inbox.has([Result])).toBeBoolean();

        // @ts-expect-error -- the agent does not listen to it, so none will ever wait
        inbox.take([Answer]);
        // @ts-expect-error -- the same
        inbox.has([Answer]);
      });
  });

  test('without a definition of what it listens to, take one of any', () => {
    Agent.of('untyped').logic(async ({ inbox }) => {
      expectTypeOf(inbox.take).toBeFunction();
      expectTypeOf(inbox.has()).toBeBoolean();
    });
  });
});

describe('an agent that is invoked without a network', () => {
  /** Reads what the user writes until nothing new is there when the model has answered. */
  const chatWith = (model: ReturnType<typeof scriptedModel>) =>
    Agent.of('writer')
      .listensTo([Message, Result])
      .emits([Answer])
      .logic(async ({ triggerEvent, inbox, emit, signal }) => {
        if (triggerEvent.name !== 'message') return;
        const messages: ModelMessage[] = [{ role: 'user', content: triggerEvent.payload.text }];
        for (;;) {
          const { message, text } = await completeModel(model, { messages }, { signal });
          if (!inbox.has([Message])) return emit(Answer.make({ text }));
          messages.push(message);
          for (const { payload } of inbox.take([Message])) {
            messages.push({ role: 'user', content: payload.text });
          }
        }
      });

  test('has an empty inbox', async () => {
    const seen: unknown[] = [];
    const agent = Agent.of('peek')
      .listensTo([Message])
      .logic(async ({ inbox }) => {
        seen.push(inbox.has(), inbox.take(), inbox.has([Message]), inbox.take([Message]));
      });
    await agent.produce({}).invoke({ triggerEvent: message('hi') });
    expect(seen).toEqual([false, [], false, []]);
  });

  test('takes from a list that the test may add to while it is at work', async () => {
    const waiting = [result(1), message('and two'), message('and three')];
    const emitted: unknown[] = [];
    const model = scriptedModel(({ messages }) => {
      if (messages.length === 4) waiting.push(message('and four'));
      return `${messages.length}`;
    });
    await chatWith(model)
      .produce({})
      .invoke({
        triggerEvent: message('one'),
        inbox: waiting,
        emit: (event) => emitted.push(event.payload),
      });
    expect(emitted).toEqual([{ text: '6' }]);
    const said = model.requests.at(-1)?.messages.filter(({ role }) => role === 'user');
    expect(said?.map(({ content }) => content)).toEqual([
      ...['one', 'and two', 'and three', 'and four'],
    ]);
    // What it did not ask for is still there.
    expect(waiting).toEqual([result(1)]);
  });

  test('takes all, or those of several definitions, in their order', async () => {
    const taken: string[][] = [];
    const agent = Agent.of('taker')
      .listensTo([Message, Result, Answer])
      .logic(async ({ inbox }) => {
        taken.push(inbox.take([Result, Message]).map(({ name }) => name));
        taken.push(inbox.take([]).map(({ name }) => name));
        taken.push(inbox.take().map(({ name }) => name));
        taken.push(inbox.take().map(({ name }) => name));
      });
    const answer = { ...Answer.make({ text: '' }), meta };
    await agent.produce({}).invoke({
      triggerEvent: message('one'),
      inbox: [message('a'), answer, result(1), message('b')],
    });
    expect(taken).toEqual([['message', 'result', 'message'], [], ['answer'], []]);
  });

  test('may be looked into by the agents of this package', () => {
    const waiting = [message('a'), result(1), message('b')];
    const inbox = inboxFrom(waiting);
    expect(inbox.peek([Message])).toEqual([message('a'), message('b')]);
    expect(inbox.peek()).toEqual(waiting);
    expect(inbox.take([Message])).toEqual([message('a'), message('b')]);
    expect(inbox.peek()).toEqual([result(1)]);
  });

  test('leaves the questions of other agents in the list, as a network does', async () => {
    const question = { ...message('?'), meta: { ...meta, eventId: 'q', correlationId: 'q' } };
    // What came of a question is none.
    const caused = { ...message('b'), meta: { ...meta, eventId: 'e', correlationId: 'q' } };
    const waiting = [question, message('a'), caused];
    const inbox = inboxFrom(waiting);
    expect(inbox.peek([Message])).toEqual([question, message('a'), caused]);
    expect(inbox.take([Message])).toEqual([message('a'), caused]);
    expect([inbox.has(), inbox.has([Message]), inbox.take()]).toEqual([false, false, []]);
    expect(waiting).toEqual([question]);
  });

  test('takes from an inbox of your own', async () => {
    const asked: unknown[] = [];
    const agent = Agent.of('taker')
      .listensTo([Message])
      .logic(async ({ inbox }) => {
        asked.push(inbox.take([Message]), inbox.has());
      });
    const inbox = { take: () => [message('own')], has: () => true } as AgentInbox<
      EventEnvelope<typeof Message>
    >;
    await agent.produce({}).invoke({ triggerEvent: message('one'), inbox });
    expect(asked).toEqual([[message('own')], true]);
  });
});

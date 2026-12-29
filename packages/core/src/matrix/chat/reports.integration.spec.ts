// @vitest-environment node
/**
 * A chat in which an agent also speaks in runs that no message of the user began, such as one that
 * reports what a job has done.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { chatEndpoint } from './chat-endpoint.js';
import { createChat } from './create-chat.js';
import { ApprovalRequested, AssistantMessage } from './events.js';
import { brokenRules } from './provider-rules.spec-helper.js';
import { gate, refunds } from './support-chat.spec-helper.js';
import { lines, network as lineTo } from './test-page.spec-helper.js';

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const JobDone = AgentNetworkEvent.of('job-done', S.Struct({ what: S.String }));

/**
 * A chat in which a call waits for the user, and a job has ended since. That is told `once`: until
 * then only a page that follows the chat knows that something goes on.
 */
async function openWithReport(once?: Promise<void>) {
  const refunded: number[] = [];
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(({ input }) => {
      refunded.push(input.amount);
      return `${input.amount} refunded`;
    });
  const model = scriptedModel(({ messages }) => {
    const last = messages[messages.length - 1];
    if (last?.role === 'tool') return `It says: ${last.content[0]?.output}`;
    return last?.content === 'Refund it' ? { toolCalls: [refunds(5)] } : 'As you like.';
  });
  const reporter = Agent.of('reporter')
    .listensTo([JobDone])
    .emits([AssistantMessage])
    .logic(async ({ triggerEvent, emit }) => {
      await once;
      const text = `${triggerEvent.payload.what} is done.`;
      const message = { role: 'assistant' as const, content: text };
      emit(AssistantMessage.make({ messageId: crypto.randomUUID(), text, message }));
    });
  const network = AgentNetwork.setup(({ mainChannel, proxy, registerAgent, endsOn }) => {
    mainChannel.proxy(proxy.sse());
    const support = LoopAgent.of('support', { model, tools: [refund] });
    for (const agent of [support, reporter]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }
    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  });
  const app = await network.start();
  closers.push(() => app.stop());
  const line = lineTo(chatEndpoint(app).fetch);
  const openPage = () => {
    const follow = once !== undefined;
    const chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch, follow });
    closers.unshift(() => chat.close());
    chat.subscribe(() => {});
    return {
      chat,
      decide: (approved: boolean) => {
        const parts = chat.getSnapshot().messages.flatMap((message) => [...message.parts]);
        const [call] = parts.flatMap((part) =>
          part.type === 'tool-call' ? [part.toolCallId] : [],
        );
        return chat.decide(`${call}`, approved);
      },
      lines: () => lines(chat.getSnapshot().messages),
      is: (status: string) => vi.waitFor(() => expect(chat.getSnapshot().status).toBe(status)),
    };
  };

  const page = openPage();
  await page.is('ready');
  await page.chat.send('Refund it');
  await page.is('awaiting-approval');
  const report = await app.start(JobDone.make({ what: 'The build' }), { contextId: '42' });
  if (!once) expect((await report.outcome()).status).toBe('completed');
  return { page, openPage, model, refunded };
}

const [asked, reported] = [
  ['user: Refund it', 'assistant: [awaiting-approval]'],
  'assistant: The build is done.',
];

describe('a report between a question to the user and the decision', () => {
  test('leaves the question open: on a page that was open, and on one that is loaded now', async () => {
    const { page, openPage } = await openWithReport();
    const later = openPage();
    await later.is('awaiting-approval');
    expect(later.lines()).toEqual([...asked, reported]);
    page.chat.reload();
    await vi.waitFor(() => expect(page.lines()).toEqual([...asked, reported]));
    expect(page.chat.getSnapshot().status).toBe('awaiting-approval');
  });

  test.each(['open', 'loaded'])('a yes on a page that was %s runs the tool', async (when) => {
    const { page, openPage, model, refunded } = await openWithReport();
    const deciding = when === 'open' ? page : openPage();
    await deciding.is('awaiting-approval');
    await deciding.decide(true);
    await deciding.is('ready');
    expect(refunded).toEqual([5]);
    const after = [
      'user: Refund it',
      'assistant: [done] It says: 5 refunded',
      'assistant: The build is done.',
    ];
    const later = openPage();
    await later.is('ready');
    expect(later.lines()).toEqual(after);
    if (when === 'loaded') expect(deciding.lines()).toEqual(after);

    // The next question comes after all of that.
    await later.chat.send('Thanks');
    await later.is('ready');
    expect(later.lines()).toEqual([...after, 'user: Thanks', 'assistant: As you like.']);
    for (const { messages } of model.requests) expect(brokenRules(messages)).toEqual([]);
    expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('The build is done.');
  });

  test('the user may write something else instead', async () => {
    const { page, openPage, refunded } = await openWithReport();
    await page.chat.send('Never mind');
    await page.is('ready');
    const later = openPage();
    await later.is('ready');
    expect(later.lines()).toEqual([
      'user: Refund it',
      'assistant: [refused]',
      'assistant: The build is done.',
      'user: Never mind',
      'assistant: As you like.',
    ]);
    expect(refunded).toEqual([]);
  });

  test('a decision waits for its end; when that takes too long, what is behind it goes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    closers.push(() => vi.useRealTimers());
    const { opened, open: tell } = gate();
    const { page, refunded } = await openWithReport(opened);
    await page.is('running');
    const decided = page.decide(true);
    const next = page.chat.send('Never mind');
    decided.catch(() => {});
    await vi.advanceTimersByTimeAsync(119_000);
    expect(page.lines()).toEqual(['user: Refund it', 'assistant: [running]', 'user: Never mind']);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(decided).rejects.toMatchObject({ kind: 'busy' });
    await expect(next).resolves.toBeUndefined();
    tell();
    await page.is('ready');
    expect(page.lines()).toEqual([
      'user: Refund it',
      'assistant: [refused]',
      'assistant: The build is done.',
      'user: Never mind',
      'assistant: As you like.',
    ]);
    expect(refunded).toEqual([]);
  });
});

import { isReport } from '../agent-network/child-ended.js';
import type { Envelope } from '../agent-network/envelope.js';
import { parseSseEventId } from '../agent-network/event-position.js';
import { storeKeyOf } from '../agent-network/history.js';
import { goingOnIn, waitingIn, wireEnvelope } from '../agent-network/plane-internals.js';
import { runUnavailableEnvelope } from '../agent-network/run-lifecycle.js';
import type { Conversation } from '../agent-network/run-registry.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import type { SseProxyHandle } from '../io/proxy-consumer.js';
import type { ExposedStream, StreamFactory } from '../io/types.js';
import type { Principal } from '../principal.js';
import type { ChatEventLike } from './apply-chat-event.js';
import { CHAT_RUNS, RUN_QUEUED, RUN_RECOVERED } from './event-names.js';
import { type ChatRuns, isRunEnd } from './page-events.js';

/** A chat, and whose it is. */
export type ChatScope = { readonly contextId: string; readonly principal: Principal | undefined };

type App = Pick<RunningNetwork, 'plane' | 'history'>;

/** The conversation of a chat, as the runtime names it. */
export const idsOf = ({ contextId, principal }: ChatScope): Conversation => ({
  contextId,
  ...(principal && { principalId: principal.id }),
});

/**
 * The start events of the runs that wait for their turn in the chat, in the order they have it. Not
 * those of reports: the agent has yet to hear of a task that is over, so nobody has said so.
 */
export const lineOf = ({ plane }: App, chat: ChatScope): readonly Envelope[] =>
  waitingIn(plane, storeKeyOf(idsOf(chat))).filter((event) => !isReport(event));

/** That the run of `start` waits, with what it waits with, as the stream of a chat says it. */
export const asWaiting = ({ plane }: App, start: Envelope): ChatEventLike => ({
  name: RUN_QUEUED,
  payload: { event: contentOf(plane, start) },
  meta: { ...start.meta, causationId: start.meta.eventId },
});

/** What the user has sent, as JSON has it. */
function contentOf(plane: RunningNetwork['plane'], start: Envelope): ChatEventLike {
  const { name, payload } = wireEnvelope(plane, start);
  return { name, payload };
}

/** Not of a run begun in another one, which the other one ends. */
export const isOfRunItself = ({ meta }: StoredEvent): boolean => meta.parentRunId === undefined;

/** The runs whose end is not among `events`: they go on, or their server is gone. */
export function goingOn(events: ReadonlyArray<StoredEvent>): string[] {
  const own = events.filter(isOfRunItself);
  const runs = new Set(own.map(({ meta }) => meta.runId));
  for (const { meta } of own.filter(isRunEnd)) runs.delete(meta.runId);
  return [...runs];
}

/**
 * `createConversationStream` of a handle for pages that show a chat. On top of the events of its runs,
 * its streams say
 *
 * - first of all which runs go on in the chat, and which wait (`m4trix:chat.runs`), and that again when
 *   this process goes on with one that another process has left behind,
 * - what those wait with (the `event` in the payload of `m4trix:run.queued`): it is in no history yet,
 * - that nobody knows how the run goes on that the page has seen last (`run-unavailable`).
 */
export function chatStreams(
  { createConversationStream }: Pick<SseProxyHandle, 'createConversationStream'>,
  options: {
    readonly app: App;
    readonly chatOf: (request: Request) => ChatScope;
    /** Whether the page gets events with this name. */
    readonly shows: (name: string) => boolean;
  },
): StreamFactory {
  const { app, chatOf, shows } = options;

  /** The run that `position` is in, when it has not ended, and is not among those `here`. */
  const lostAt = async (chat: ChatScope, position: string, here: ReturnType<typeof goingOnIn>) => {
    const { runId } = parseSseEventId(position) ?? {};
    if (runId === undefined || here.some((it) => it.runId === runId)) return undefined;
    const events = await app.history({ ...chat, runId }).run();
    return goingOn(events).includes(runId) ? (events[0] as StoredEvent).meta : undefined;
  };

  async function* tell(stream: ExposedStream, chat: ChatScope): AsyncIterableIterator<Envelope> {
    const runsHere = () => goingOnIn(app.plane, chat.contextId, chat.principal?.id);
    const sayRuns = (): Envelope => {
      const runs: ChatRuns = {
        running: runsHere().flatMap(({ runId, isEnding }) => (isEnding ? [] : [runId])),
        waiting: lineOf(app, chat).map(({ meta }) => meta.runId),
      };
      return { name: CHAT_RUNS, meta: { contextId: chat.contextId, runId: '' }, payload: runs };
    };
    // The stream follows by now: whatever changes from here on is among its events.
    const here = runsHere();
    yield sayRuns();
    // It has none only when its page has left before, and then nobody reads this.
    const lost = await lostAt(chat, stream.startId as string, here);
    if (lost) yield runUnavailableEnvelope(lost);

    const told = new Set<string>();
    for await (const event of stream) {
      const { name, meta, payload } = event;
      const start =
        name === RUN_QUEUED && !told.has(meta.runId)
          ? lineOf(app, chat).find((it) => it.meta.runId === meta.runId)
          : undefined;
      if (!start || !shows(start.name)) {
        yield event;
        // The page may have been told that nobody has it.
        if (name === RUN_RECOVERED && runsHere().some(({ runId }) => runId === meta.runId)) {
          yield sayRuns();
        }
        continue;
      }
      told.add(meta.runId);
      yield {
        ...event,
        payload: { ...(payload as object), event: contentOf(app.plane, start) },
      };
    }
  }

  return (req, consumer) =>
    createConversationStream(req, (stream) => {
      const chat = chatOf(req.request as Request);
      return consumer({ ...stream, [Symbol.asyncIterator]: () => tell(stream, chat) });
    });
}

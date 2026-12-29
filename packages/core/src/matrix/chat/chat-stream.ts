import { isReport } from '../agent-network/child-ended.js';
import type { Envelope } from '../agent-network/envelope.js';
import { parseSseEventId } from '../agent-network/event-position.js';
import { storeKeyOf } from '../agent-network/history.js';
import { goingOnIn, recordsIn, waitingIn, wireEnvelope } from '../agent-network/plane-internals.js';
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
  allInLine({ plane }, chat).filter((event) => !isReport(event));

const allInLine = ({ plane }: Pick<App, 'plane'>, chat: ChatScope): readonly Envelope[] =>
  waitingIn(plane, storeKeyOf(idsOf(chat)));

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

/** So many of the newest events of a chat name every run that goes on in it: the others are over. */
const NEWEST = 100;

/**
 * The runs that go on in the chat on other servers, when `events` are its newest ones and those `here`
 * go on on this one. Also one whose server has just died: somebody ends it, or carries it on.
 */
export async function goingOnElsewhere(
  { plane }: Pick<App, 'plane'>,
  chat: ChatScope,
  events: ReadonlyArray<StoredEvent>,
  here: ReadonlyArray<string>,
): Promise<string[]> {
  const recordOf = recordsIn(plane);
  if (!recordOf) return [];
  const newest = events.slice(-NEWEST);
  // Those begun in one may have said so much in the chat since that nothing of its own is among them.
  const parents = newest.flatMap(({ meta }) => meta.parentRunId ?? []);
  /** The run itself, or the one that it was begun in, when that goes on elsewhere. */
  const openWith = async (runId: string): Promise<string[]> => {
    if (here.includes(runId)) return [];
    const run = await recordOf({ ...idsOf(chat), runId });
    if (run?.parentRunId !== undefined) return openWith(run.parentRunId);
    return run?.open ? [runId] : [];
  };
  const found = [...new Set([...goingOn(newest), ...parents])].map(openWith);
  return [...new Set((await Promise.all(found)).flat())];
}

/**
 * `createConversationStream` of a handle for pages that show a chat. On top of the events of its runs,
 * its streams say
 *
 * - first of all which runs go on in the chat, and which wait (`m4trix:chat.runs`), and that again when
 *   a process goes on with one that another process has left behind,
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

  /** The run that `position` is in, when it has not ended, and nobody knows of it. */
  const lostAt = async (chat: ChatScope, position: string, known: ReadonlyArray<string>) => {
    const { runId } = parseSseEventId(position) ?? {};
    if (runId === undefined || known.includes(runId)) return undefined;
    const events = await app.history({ ...chat, runId }).run();
    if (!goingOn(events).includes(runId)) return undefined;
    // It ends, or has ended a moment ago: that is among the events of the stream.
    const isKnown = (await recordsIn(app.plane)?.({ ...idsOf(chat), runId })) !== undefined;
    return isKnown ? undefined : (events[0] as StoredEvent).meta;
  };

  async function* tell(stream: ExposedStream, chat: ChatScope): AsyncIterableIterator<Envelope> {
    /** What the page is told of the runs of the chat, and all that somebody has: also one that ends. */
    const readRuns = async () => {
      const own = goingOnIn(app.plane, chat.contextId, chat.principal?.id);
      const inLine = allInLine(app, chat);
      const here = own.map(({ runId }) => runId);
      const recordOf = recordsIn(app.plane);
      const newest = recordOf ? await app.history(chat).context({ limit: NEWEST }) : { events: [] };
      const [elsewhere, answers] = await Promise.all([
        goingOnElsewhere(app, chat, newest.events, here),
        Promise.all(inLine.map(({ meta }) => recordOf?.({ ...idsOf(chat), runId: meta.runId }))),
      ]);
      // Another server may have had one that waits here. This one finds that out when its turn comes.
      const begunBefore = inLine.filter((_, at) => answers[at] !== undefined);
      const waiting = inLine
        .filter((start) => !begunBefore.includes(start) && !isReport(start))
        .map(({ meta }) => meta.runId);
      const running = own.flatMap(({ runId, isEnding }) => (isEnding ? [] : [runId]));
      const payload: ChatRuns = { running: [...running, ...elsewhere], waiting };
      const said: Envelope = {
        name: CHAT_RUNS,
        meta: { contextId: chat.contextId, runId: '' },
        payload,
      };
      const known = [...here, ...elsewhere];
      const begun = new Set([...known, ...begunBefore.map(({ meta }) => meta.runId)]);
      return { said, known, begun };
    };
    // The stream follows by now: whatever changes from here on is among its events.
    const { said, known, begun } = await readRuns();
    yield said;
    // It has none only when its page has left before, and then nobody reads this.
    const lost = await lostAt(chat, stream.startId as string, known);
    if (lost) yield runUnavailableEnvelope(lost);

    const told = new Set<string>();
    for await (const event of stream) {
      const { name, meta, payload } = event;
      // The line of this server may be behind what the page is told and has loaded.
      if (name === RUN_QUEUED && begun.has(meta.runId)) continue;
      const start =
        name === RUN_QUEUED && !told.has(meta.runId)
          ? lineOf(app, chat).find((it) => it.meta.runId === meta.runId)
          : undefined;
      if (!start || !shows(start.name)) {
        yield event;
        if (name === RUN_RECOVERED) {
          // The page may have been told that nobody has it.
          const { said, known } = await readRuns();
          if (known.includes(meta.runId)) yield said;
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

import type {
  RunCancelledPayload,
  RunCompletedPayload,
  RunFailedPayload,
} from '../agent-network/run-lifecycle.js';
import type { ChatEventLike } from './apply-chat-event.js';
import type { ChatFilePart } from './chat-message.js';
import { ChatEventName, RunEndName } from './event-names.js';

// This file goes into browser bundles: it imports types and names, nothing that runs a network.

/** A file as it goes to the server: base64, or a `data:` URL. */
export type ChatFile = Omit<ChatFilePart, 'type'>;

/** An event that starts a run, as `chatEndpoint` takes it: the JSON body of the request. */
export type ChatStartEvent = { readonly name: string; readonly payload: unknown };

/** What the user wrote, as the event that starts a run (`UserMessage` on the server). */
export function userMessage(
  text: string,
  { files = [] }: { readonly files?: ReadonlyArray<ChatFile> } = {},
): ChatStartEvent {
  return {
    name: ChatEventName.userMessage,
    payload: { text, ...(files.length > 0 && { files }) },
  };
}

/** Yes or no to a tool call, as the event that starts a run (`ApprovalDecided` on the server). */
export function approvalDecided(
  toolCallId: string,
  approved: boolean,
  reason?: string,
): ChatStartEvent {
  return {
    name: ChatEventName.approvalDecided,
    payload: { toolCallId, approved, ...(reason !== undefined && { reason }) },
  };
}

/** The last event of a run. */
export type RunEndEvent = Omit<ChatEventLike, 'name' | 'payload'> &
  (
    | { readonly name: 'm4trix:run.completed'; readonly payload: RunCompletedPayload }
    | { readonly name: 'm4trix:run.failed'; readonly payload: RunFailedPayload }
    | { readonly name: 'm4trix:run.cancelled'; readonly payload: RunCancelledPayload }
  );

/** The payload of `m4trix:chat.runs`: the runs of a chat at the moment, by their ids. */
export type ChatRuns = {
  /** Those that go on. Not those begun in another one. */
  readonly running: ReadonlyArray<string>;
  /** Those that wait for their turn. */
  readonly waiting: ReadonlyArray<string>;
};

const runEnds: ReadonlyArray<string> = Object.values(RunEndName);

/** Whether `event` is the end of a run, whatever ended it: its `name` says which it was. */
export const isRunEnd = <E extends ChatEventLike>(event: E): event is E & RunEndEvent =>
  runEnds.includes(event.name);

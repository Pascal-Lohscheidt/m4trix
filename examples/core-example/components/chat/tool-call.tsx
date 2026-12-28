import type { ChatToolPart } from '@m4trix/core/chat';
import type { AgentChat } from './types';

type ToolCallProps = Pick<AgentChat, 'status' | 'decide'> & { call: ChatToolPart };

export function ToolCall({ call, status, decide }: ToolCallProps) {
  const { toolCallId, toolName, input, output, state } = call;
  const isAtWork = state === 'running' && status === 'running';

  return (
    <div className="w-full max-w-[85%] rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
      <div className="flex items-center gap-1.5">
        <span className="font-mono font-medium text-zinc-900 dark:text-zinc-100">{toolName}</span>
        <span>{labelOf(call, status)}</span>
        {isAtWork && (
          <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400 dark:bg-amber-500" />
        )}
      </div>
      <pre className="mt-1 whitespace-pre-wrap break-words font-mono">{asText(input)}</pre>
      {output !== undefined && (
        <pre className="mt-1 whitespace-pre-wrap break-words border-t border-zinc-200 pt-1 font-mono dark:border-zinc-800">
          {asText(output)}
        </pre>
      )}
      {state === 'awaiting-approval' && (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => decide(toolCallId, true)}
            disabled={status !== 'idle'}
            className="rounded-lg bg-zinc-900 px-3 py-1.5 font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => decide(toolCallId, false)}
            disabled={status !== 'idle'}
            className="rounded-lg border border-zinc-300 px-3 py-1.5 font-medium text-zinc-900 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-100"
          >
            Refuse
          </button>
        </div>
      )}
    </div>
  );
}

function labelOf({ state, approved }: ChatToolPart, status: AgentChat['status']): string {
  if (state === 'awaiting-approval') return 'awaiting approval';
  if (state !== 'running' || status === 'running') return state;
  // Nothing is going on: it waits until all calls of its step are decided, or its run has failed.
  return approved ? 'approved' : 'no result';
}

const asText = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

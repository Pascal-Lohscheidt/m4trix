'use client';

import { createTimeline, onScroll, stagger, utils } from 'animejs';
import { useRef } from 'react';
import { useAnimeScope } from './useAnimeScope';

// The wire format FetchEndpoint writes: the start event's position first, then one SSE message per
// envelope of this run on the client channel. Durable events carry an `id:` (contextId/runId/
// eventId) to resume from; transient ones (token chunks) do not. The run-end event closes it.
const START_ID = 'chat-7/9b2e…/5d3a…';

const FRAMES = [
  {
    id: 'f1',
    sseId: 'chat-7/9b2e…/a41f…',
    name: 'plan',
    payload: '{"steps":["Search checkout errors since 14:02",…]}',
  },
  {
    id: 'f2',
    sseId: 'chat-7/9b2e…/c07e…',
    name: 'approval-requested',
    payload: '{"action":"Roll back deploy 4f2a1c"}',
  },
  { id: 'f3', name: 'chunk', payload: '{"delta":"Rolled back 4f2a1c."}' },
  {
    id: 'f4',
    sseId: 'chat-7/9b2e…/e9b2…',
    name: 'm4trix:run.completed',
    payload: '{"reason":"terminal-event","event":"answer"}',
    end: true,
  },
];

export default function SseStreamGraphic() {
  const root = useRef<HTMLDivElement>(null);

  useAnimeScope(root, (el) => {
    const frames = el.querySelectorAll('[data-frame]');
    utils.set(frames, { opacity: 0, y: 6 });

    createTimeline({
      loop: true,
      defaults: { ease: 'out(3)' },
      autoplay: onScroll({ target: el, enter: 'bottom top', leave: 'top bottom' }),
    })
      .add(frames, { opacity: [0, 1], y: [6, 0], duration: 360, delay: stagger(480) }, 500)
      .add(frames, { opacity: 0, duration: 400 }, '+=2600');
  });

  return (
    <div ref={root} className="gfx-card console-shadow h-full">
      <div className="gfx-head">
        <span className="truncate">terminal</span>
      </div>
      <div className="flex flex-col gap-4 p-4 font-mono text-[12px] leading-relaxed sm:p-5">
        <p className="text-text-2">
          <span className="text-(--accent)">$</span> curl -N localhost:3000/api/chat \
          <br />
          &nbsp;&nbsp;-H &apos;x-chat-id: chat-7&apos; \
          <br />
          &nbsp;&nbsp;--json &apos;{'{'}&quot;text&quot;:&quot;Checkout p95 jumped&quot;{'}'}&apos;
        </p>
        <p data-frame className="truncate text-text-4">
          id: {START_ID}
        </p>
        {FRAMES.map((frame) => (
          <p key={frame.id} data-frame className="min-w-0">
            {frame.sseId ? (
              <span className="block truncate text-text-4">id: {frame.sseId}</span>
            ) : null}
            <span className="block text-text-3">
              event:{' '}
              <span className={frame.end ? 'text-success' : 'text-(--accent)'}>{frame.name}</span>
            </span>
            <span className="block truncate text-text-3">
              data: {'{'}&quot;name&quot;:&quot;{frame.name}&quot;,&quot;meta&quot;:{'{…}'}
              ,&quot;payload&quot;:
              <span className="text-text-1">{frame.payload}</span>
              {'}'}
            </span>
          </p>
        ))}
        <p data-frame className="text-text-2">
          <span className="text-(--accent)">$</span> <span className="console-caret" />
        </p>
      </div>
    </div>
  );
}

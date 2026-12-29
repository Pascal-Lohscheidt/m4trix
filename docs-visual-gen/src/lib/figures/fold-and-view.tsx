import { ChatCircleText, EnvelopeSimple, Sparkle, Stack } from '@phosphor-icons/react/dist/ssr';
import type { ReactNode } from 'react';
import { Arrow } from '../Arrow';
import { type Box, boxStyle } from '../geometry';
import { Tag } from '../Tag';
import { Caption, Region } from './parts';

const TOP = 92;
const HEIGHT = 312;
const STORE = { x: 32, y: TOP, w: 236, h: HEIGHT };
const STATE = { x: 344, y: TOP, w: 236, h: HEIGHT };
const VIEW = { x: 652, y: TOP + 118, w: 236, h: HEIGHT - 118 };

const EVENTS = [
  'prompt',
  'model-step',
  'tool-result',
  'reply',
  'prompt',
  'model-step',
  'tool-result',
  'tool-result',
];

/** concepts/context: every event stays, a fold makes a state of them, a view makes it fit. */
export function FoldAndView() {
  return (
    <>
      <Region tone="mint" box={STORE} />
      <Tag box={STORE} offset={20} kind="store" name="events" ink="var(--dv-mint-ink)" />
      <Region tone="glass" box={STATE} />
      <Tag box={STATE} offset={20} kind="fold" name="state" ink="var(--dv-network-ink)" />
      <Region tone="sand" box={VIEW} />
      <Tag box={VIEW} offset={20} kind="view" name="request" ink="var(--dv-sand-ink)" />

      {EVENTS.map((name, i) => (
        <Row
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
          key={i}
          box={{ x: STORE.x + 16, y: TOP + 27 + i * 34, w: STORE.w - 32, h: 28 }}
          icon={<EnvelopeSimple size={14} weight="fill" />}
        >
          {name}
        </Row>
      ))}

      <Row box={segment(0, 36)} icon={<Stack size={15} weight="fill" />} old>
        user
      </Row>
      <Row box={segment(1, 54)} icon={<Stack size={15} weight="fill" />} old detail="+ result">
        step
      </Row>
      <Row box={segment(2, 36)} icon={<Stack size={15} weight="fill" />} old>
        reply
      </Row>
      <Row box={segment(3, 36)} icon={<Stack size={15} weight="fill" />}>
        user
      </Row>
      <Row box={segment(4, 70)} icon={<Stack size={15} weight="fill" />} detail="+ 2 results">
        step
      </Row>

      <Row
        box={{ x: VIEW.x + 16, y: VIEW.y + 27, w: VIEW.w - 32, h: 36 }}
        icon={<Sparkle size={15} weight="fill" />}
        summary
      >
        summary
      </Row>
      <Row
        box={{ x: VIEW.x + 16, y: VIEW.y + 69, w: VIEW.w - 32, h: 36 }}
        icon={<Stack size={15} weight="fill" />}
      >
        user
      </Row>
      <Row
        box={{ x: VIEW.x + 16, y: VIEW.y + 111, w: VIEW.w - 32, h: 62 }}
        icon={<Stack size={15} weight="fill" />}
        detail="+ 2 results"
      >
        step
      </Row>

      <Arrow
        points={[
          { x: 274, y: TOP + HEIGHT / 2 },
          { x: 338, y: TOP + HEIGHT / 2 },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 586, y: TOP + 74 },
          { x: 770, y: TOP + 74 },
          { x: 770, y: VIEW.y - 20 },
        ]}
      />
      <Arrow
        points={[
          { x: 586, y: TOP + 238 },
          { x: 646, y: TOP + 238 },
        ]}
      />

      <Caption at={{ x: 150, y: 38 }} strong>
        everything that happened
      </Caption>
      <Caption at={{ x: 462, y: 38 }} strong>
        what it means
      </Caption>
      <Caption at={{ x: 770, y: 38 }} strong>
        what the model reads
      </Caption>
      <Caption at={{ x: 676, y: TOP + 56 }}>compact</Caption>

      <Caption at={{ x: 150, y: 434 }}>kept for good</Caption>
      <Caption at={{ x: 462, y: 434 }}>made of the events, cached</Caption>
      <Caption at={{ x: 770, y: 434 }}>
        <span className="dv-inline">
          <ChatCircleText size={15} weight="fill" color="var(--dv-sand-ink)" />
          within a budget of tokens
        </span>
      </Caption>
    </>
  );
}

const HEIGHTS = [36, 54, 36, 36, 70];

function segment(index: number, h: number): Box {
  const above = HEIGHTS.slice(0, index).reduce((sum, height) => sum + height + 8, 0);
  return { x: STATE.x + 16, y: TOP + 27 + above, w: STATE.w - 32, h };
}

function Row({
  box,
  icon,
  old,
  summary,
  detail,
  children,
}: {
  box: Box;
  icon: ReactNode;
  old?: boolean;
  summary?: boolean;
  detail?: string;
  children: ReactNode;
}) {
  return (
    <div
      className="dv-row"
      data-old={old || undefined}
      data-summary={summary || undefined}
      style={boxStyle(box)}
    >
      {icon}
      {children}
      {detail ? <span className="dv-row-detail">{detail}</span> : null}
    </div>
  );
}

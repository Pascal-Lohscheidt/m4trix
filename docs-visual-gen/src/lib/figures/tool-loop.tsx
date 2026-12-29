import { CaretRight, Robot, Wrench } from '@phosphor-icons/react/dist/ssr';
import { Fragment } from 'react';
import { Agent } from '../Agent';
import { Arrow } from '../Arrow';
import { boxStyle } from '../geometry';
import { Tag } from '../Tag';
import { Token } from '../Token';
import { Caption, Chip, Region } from './parts';

const BOX = { x: 226, y: 40, w: 468, h: 322 };
const TOOLS = { x: 254, y: 240, w: 412, h: 82 };
const TOOL_NAMES = ['find_order', 'search', 'refund'];
/** What a page gets of a turn with one call. */
const STREAM = ['TextDelta', 'ToolStarted', 'ToolFinished', 'TextDelta', 'AssistantMessage'];
const MODEL_Y = 112;
const MODEL_X = 460;

/** concepts/tools and guides/loop-agent: the model calls tools until it has an answer. */
export function ToolLoop() {
  return (
    <>
      <Region tone="glass" box={BOX} />
      <Tag
        box={BOX}
        offset={28}
        name="LoopAgent"
        ink="var(--dv-network-ink)"
        icon={<Robot size={16} weight="duotone" color="var(--dv-network-ink)" />}
      />
      <Region tone="sand" box={TOOLS} />

      <Arrow
        points={[
          { x: 176, y: MODEL_Y },
          { x: 382, y: MODEL_Y },
        ]}
      />
      <Arrow
        points={[
          { x: 538, y: MODEL_Y },
          { x: 726, y: MODEL_Y },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 414, y: 154 },
          { x: 414, y: 236 },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 506, y: 236 },
          { x: 506, y: 154 },
        ]}
      />

      <Agent at={{ x: MODEL_X, y: MODEL_Y }} name="model" />
      <Token id="tool-loop-user" at={{ x: 104, y: MODEL_Y }} label="UserMessage" visible />
      <Token id="tool-loop-answer" at={{ x: 820, y: MODEL_Y }} label="AssistantMessage" visible />
      <Caption at={{ x: 104, y: MODEL_Y + 36 }}>begins the turn</Caption>
      <Caption at={{ x: 820, y: MODEL_Y + 36 }}>ends the turn</Caption>
      <Caption at={{ x: 616, y: MODEL_Y - 18 }}>no more calls</Caption>

      <Caption at={{ x: 400, y: 195 }} align="right" strong>
        calls
      </Caption>
      <Caption at={{ x: 520, y: 195 }} align="left" strong>
        results
      </Caption>

      <div className="dv-line-up" style={boxStyle(TOOLS)}>
        {TOOL_NAMES.map((name) => (
          <div key={name}>
            <Chip icon={<Wrench size={15} weight="duotone" />} label={name} />
          </div>
        ))}
      </div>
      <Caption at={{ x: MODEL_X, y: 343 }}>
        at most <b>maxSteps</b> times, 50 by default
      </Caption>

      <div className="dv-line-up" style={boxStyle({ x: 28, y: 386, w: 864, h: 40 })}>
        <span className="dv-line-up-label">the page gets</span>
        {STREAM.map((name, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
          <Fragment key={i}>
            {i > 0 ? <CaretRight size={12} weight="bold" color="var(--dv-ink-3)" /> : null}
            <span className="dv-pill">{name}</span>
          </Fragment>
        ))}
      </div>
    </>
  );
}

import { CheckCircle, HandPalm, Lightning, User, Wrench } from '@phosphor-icons/react/dist/ssr';
import { Arrow } from '../Arrow';
import { Tag } from '../Tag';
import { Token } from '../Token';
import { Caption, Chip, Region } from './parts';

const RUN_1 = { x: 32, y: 48, w: 356, h: 156 };
const RUN_2 = { x: 536, y: 48, w: 352, h: 156 };
const STORE = { x: 32, y: 288, w: 856, h: 84 };
const EVENT_Y = 330;

/** guides/approvals: the question ends a run, and the decision begins the next one. */
export function ApprovalTwoRuns() {
  return (
    <>
      <Region tone="glass" box={RUN_1} />
      <Tag box={RUN_1} offset={24} name="run 1" ink="var(--dv-network-ink)" />
      <Region tone="glass" box={RUN_2} />
      <Tag box={RUN_2} offset={24} name="run 2" ink="var(--dv-network-ink)" />
      <Region tone="mint" box={STORE} />
      <Tag
        box={STORE}
        edge="bottom"
        offset={24}
        kind="store"
        name="one conversation"
        ink="var(--dv-mint-ink)"
      />

      <Arrow
        points={[
          { x: 112, y: EVENT_Y - 22 },
          { x: 112, y: 154 },
        ]}
      />
      <Arrow
        points={[
          { x: 296, y: 154 },
          { x: 296, y: EVENT_Y - 22 },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 390, y: EVENT_Y },
          { x: 432, y: EVENT_Y },
          { x: 432, y: 214 },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 492, y: 214 },
          { x: 492, y: EVENT_Y },
          { x: 528, y: EVENT_Y },
        ]}
      />
      <Arrow
        points={[
          { x: 616, y: EVENT_Y - 22 },
          { x: 616, y: 154 },
        ]}
      />
      <Arrow
        points={[
          { x: 800, y: 154 },
          { x: 800, y: EVENT_Y - 22 },
        ]}
      />

      <Arrow
        points={[
          { x: 180, y: 124 },
          { x: 214, y: 124 },
        ]}
      />
      <Arrow
        points={[
          { x: 682, y: 124 },
          { x: 718, y: 124 },
        ]}
      />
      <Chip
        at={{ x: 118, y: 124 }}
        tone="agent"
        icon={<Lightning size={15} weight="fill" />}
        label="support"
        detail="the agent"
      />
      <Chip
        at={{ x: 296, y: 124 }}
        tone="rose"
        icon={<HandPalm size={15} weight="fill" />}
        label="refund_order"
        detail="needs a yes"
      />
      <Chip
        at={{ x: 620, y: 124 }}
        tone="agent"
        icon={<Lightning size={15} weight="fill" />}
        label="support"
        detail="the agent"
      />
      <Chip
        at={{ x: 800, y: 124 }}
        tone="mint"
        icon={<Wrench size={15} weight="fill" />}
        label="refund_order"
        detail="runs, once"
      />

      <div className="dv-person" style={{ left: 462, top: 96 }}>
        <User size={30} weight="fill" />
      </div>
      <Caption at={{ x: 462, y: 148 }} strong>
        a person decides
      </Caption>
      <Caption at={{ x: 462, y: 178 }} width={130}>
        in a minute or in a month
      </Caption>

      <Token id="approval-user" at={{ x: 112, y: EVENT_Y }} label="UserMessage" visible />
      <Token id="approval-asked" at={{ x: 296, y: EVENT_Y }} label="ApprovalRequested" visible />
      <Token id="approval-decided" at={{ x: 616, y: EVENT_Y }} label="ApprovalDecided" visible />
      <Token
        id="approval-answer"
        at={{ x: 794, y: EVENT_Y }}
        label="AssistantMessage"
        icon={<CheckCircle size={14} weight="fill" />}
        visible
      />
    </>
  );
}

import {
  ArrowCounterClockwise,
  CreditCard,
  Database,
  HardDrives,
  Lightning,
  XCircle,
} from '@phosphor-icons/react/dist/ssr';
import { Arrow } from '../Arrow';
import { Tag } from '../Tag';
import { Token } from '../Token';
import { Caption, Chip, Region } from './parts';

const SERVER_1 = { x: 32, y: 96, w: 420, h: 104 };
const SERVER_2 = { x: 494, y: 352, w: 394, h: 100 };
const STORE = { x: 32, y: 238, w: 856, h: 78 };
const STORE_Y = 277;

/** guides/crash-recovery: server 1 dies after a payment, and server 2 goes on without a second one. */
export function CrashRecovery() {
  return (
    <>
      <Region tone="glass" box={SERVER_1} />
      <Tag
        box={SERVER_1}
        offset={24}
        name="server 1"
        icon={<HardDrives size={15} weight="duotone" color="var(--dv-ink-2)" />}
      />
      <Region tone="mint" box={STORE} />
      <Tag
        box={STORE}
        offset={660}
        kind="store"
        name="Postgres"
        ink="var(--dv-mint-ink)"
        icon={<Database size={15} weight="duotone" color="var(--dv-mint-ink)" />}
      />
      <Region tone="glass" box={SERVER_2} />
      <Tag
        box={SERVER_2}
        edge="bottom"
        offset={24}
        name="server 2"
        icon={<HardDrives size={15} weight="duotone" color="var(--dv-ink-2)" />}
      />

      {/* Server 1: it gets the order, pays, keeps the receipt, and dies. */}
      <Arrow
        points={[
          { x: 116, y: STORE_Y - 20 },
          { x: 116, y: 176 },
        ]}
      />
      <Arrow
        points={[
          { x: 180, y: 150 },
          { x: 210, y: 150 },
        ]}
      />
      <Arrow
        tone="strong"
        points={[
          { x: 292, y: 126 },
          { x: 292, y: 62 },
        ]}
      />
      <Arrow
        points={[
          { x: 292, y: 174 },
          { x: 292, y: STORE_Y - 20 },
        ]}
      />
      <Chip
        at={{ x: 292, y: 38 }}
        tone="mint"
        icon={<CreditCard size={15} weight="fill" />}
        label="payment service"
      />
      <Caption at={{ x: 306, y: 78 }} align="left" strong>
        pays
      </Caption>
      <Chip
        at={{ x: 114, y: 150 }}
        tone="agent"
        icon={<Lightning size={15} weight="fill" />}
        label="cashier"
      />
      <Chip at={{ x: 292, y: 150 }} label="once('charge')" />
      <span className="dv-mark" style={{ left: 452, top: 148 }}>
        <XCircle size={38} weight="fill" color="var(--dv-rose-ink)" />
      </span>

      {/* The silence in between. */}
      <Caption at={{ x: 486, y: 138 }} align="left" strong>
        The server crashes
      </Caption>
      <Caption at={{ x: 486, y: 168 }} align="left" width={380}>
        After 30 seconds without a sign of life, another one takes the run.
      </Caption>

      <Token id="crash-order" at={{ x: 116, y: STORE_Y }} label="order-placed" visible />
      <Token
        id="crash-receipt"
        at={{ x: 292, y: STORE_Y }}
        label="charge: receipt"
        neutral
        icon={<CreditCard size={13} weight="fill" />}
        visible
      />
      <Token id="crash-paid" at={{ x: 812, y: STORE_Y }} label="order-paid" visible />

      {/* Server 2: the same again, but the receipt is there. */}
      <Arrow
        tone="strong"
        points={[
          { x: 292, y: STORE_Y + 20 },
          { x: 292, y: 334 },
          { x: 730, y: 334 },
          { x: 730, y: 376 },
        ]}
      />
      <Arrow
        points={[
          { x: 624, y: 402 },
          { x: 646, y: 402 },
        ]}
      />
      <Arrow
        points={[
          { x: 814, y: 402 },
          { x: 846, y: 402 },
          { x: 846, y: STORE_Y + 20 },
        ]}
      />
      <Caption at={{ x: 306, y: 356 }} align="left" strong>
        the receipt is there
      </Caption>
      <Caption at={{ x: 306, y: 378 }} align="left">
        nobody pays twice
      </Caption>
      <Chip
        at={{ x: 570, y: 402 }}
        tone="agent"
        icon={<ArrowCounterClockwise size={15} weight="bold" />}
        label="cashier"
        detail="again"
      />
      <Chip at={{ x: 730, y: 402 }} label="once('charge')" detail="does not run" />
    </>
  );
}

import { Broadcast, SignIn } from '@phosphor-icons/react/dist/ssr';
import { Agent } from '../Agent';
import { Channel } from '../Channel';
import { EventStack } from '../EventStack';
import { Network } from '../Network';
import { Port } from '../Port';

/**
 * concepts/networks: the network of that page plus a logger. Agents sit where channels overlap:
 * planner in main ∩ plans subscribes to one and publishes to the other.
 */
export function NetworkAnatomy() {
  return (
    <>
      <Network box={{ x: 76, y: 48, w: 706, h: 464 }} />
      <Channel name="main" tone="sand" box={{ x: 110, y: 108, w: 640, h: 118 }} />
      <Channel name="plans" tone="rose" box={{ x: 330, y: 82, w: 210, h: 400 }} labelOffset={62} />
      <Channel
        name="client"
        tone="mint"
        box={{ x: 330, y: 352, w: 560, h: 118 }}
        labelOffset={232}
      />

      <Port at={{ x: 76, y: 167 }} label="expose()" icon={<SignIn size={16} weight="bold" />} />
      <Port
        at={{ x: 790, y: 411 }}
        label="proxy.sse()"
        icon={<Broadcast size={16} weight="bold" />}
      />

      <Agent at={{ x: 234, y: 167 }} name="logger" />
      <Agent at={{ x: 435, y: 167 }} name="planner" />
      <Agent at={{ x: 435, y: 411 }} name="writer" />

      <EventStack at={{ x: 645, y: 170 }} name="topic" payload="{ text }" depth={1} />
      <EventStack at={{ x: 433, y: 290 }} name="outline" payload="{ points }" depth={1} />
      <EventStack at={{ x: 626, y: 414 }} name="draft" payload="{ text }" depth={1} />
    </>
  );
}

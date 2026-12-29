import { Broadcast, CheckCircle, SignIn } from '@phosphor-icons/react/dist/ssr';
import { Agent } from '../Agent';
import { Arrow } from '../Arrow';
import { Channel } from '../Channel';
import { ClientCard } from '../ClientCard';
import { Network } from '../Network';
import { Port } from '../Port';
import { Token } from '../Token';
import { Step } from './parts';

const MAIN_Y = 142;
const CLIENT_Y = 318;
const PORT_X = 312;
const AGENT = { x: 770, y: 230 };

/** getting-started/whats-happening: the numbers are those of the list on that page. */
export function RequestFlow() {
  return (
    <>
      <Network box={{ x: PORT_X, y: 44, w: 568, h: 372 }} />
      <Channel name="main" tone="sand" box={{ x: 372, y: 88, w: 480, h: 156 }} />
      <Channel
        name="client"
        tone="mint"
        box={{ x: 372, y: 216, w: 480, h: 156 }}
        labelEdge="bottom"
      />

      <Arrow
        points={[
          { x: 212, y: MAIN_Y },
          { x: 244, y: MAIN_Y },
        ]}
      />
      <Arrow
        points={[
          { x: 376, y: MAIN_Y },
          { x: AGENT.x, y: MAIN_Y },
          { x: AGENT.x, y: 190 },
        ]}
      />
      <Arrow
        points={[
          { x: AGENT.x, y: 270 },
          { x: AGENT.x, y: CLIENT_Y },
          { x: 388, y: CLIENT_Y },
        ]}
      />
      <Arrow
        points={[
          { x: 242, y: CLIENT_Y },
          { x: 214, y: CLIENT_Y },
        ]}
      />

      <ClientCard
        id="request-flow-browser"
        box={{ x: 28, y: 96, w: 182, h: 268 }}
        prompt="Hi"
        chunks={['You asked: Hi']}
        revealed
      />

      <Port
        at={{ x: PORT_X, y: MAIN_Y }}
        label="expose()"
        icon={<SignIn size={16} weight="bold" />}
      />
      <Port
        at={{ x: PORT_X, y: CLIENT_Y }}
        label="proxy.sse()"
        icon={<Broadcast size={16} weight="bold" />}
      />
      <Agent at={AGENT} name="answerer" />

      <Token id="request-flow-question" at={{ x: 560, y: MAIN_Y }} label="question" visible />
      <Token id="request-flow-answer" at={{ x: 632, y: CLIENT_Y }} label="answer" visible />
      <Token
        id="request-flow-end"
        at={{ x: 494, y: CLIENT_Y }}
        label="run.completed"
        neutral
        icon={<CheckCircle size={14} weight="fill" />}
        visible
      />

      <Step at={{ x: 312, y: 104 }} n={1} />
      <Step at={{ x: 560, y: 109 }} n={2} />
      <Step at={{ x: 842, y: 197 }} n={3} />
      <Step at={{ x: 632, y: 285 }} n={4} />
      <Step at={{ x: 312, y: 280 }} n={5} />
      <Step at={{ x: 494, y: 285 }} n={6} />
    </>
  );
}

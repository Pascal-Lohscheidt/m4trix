import { Agent, Channel, EventStack, Frame, Network, Token, Wires } from '../lib';
import { OgCopy } from '../lib/brand/OgCopy';
import type { SceneProps } from './manifest';

/** Drawn larger than in the docs, so the names can still be read in a feed. */
const ZOOM = 1.3;

/**
 * Link preview for the website, dark like the landing page: a planner hands the writer an
 * outline, a question comes in on one channel and the answer leaves on another. The network
 * runs off the right edge.
 */
export function OgSite({ meta }: SceneProps) {
  return (
    <Frame width={meta.width} height={meta.height} theme="dark">
      <div
        style={{
          position: 'absolute',
          left: 660,
          top: 70,
          width: 560,
          height: 470,
          borderRadius: '50%',
          background: 'rgba(124, 58, 237, 0.17)',
          filter: 'blur(90px)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          transform: `scale(${ZOOM})`,
          transformOrigin: '0 0',
        }}
      >
        <Network box={{ x: 459, y: 42, w: 560, h: 402 }} />

        <Channel
          name="plans"
          tone="rose"
          box={{ x: 512, y: 76, w: 190, h: 342 }}
          labelEdge="bottom"
        />
        <Channel
          name="main"
          tone="sand"
          box={{ x: 484, y: 104, w: 500, h: 122 }}
          labelOffset={246}
        />
        <Channel
          name="client"
          tone="mint"
          box={{ x: 512, y: 274, w: 500, h: 122 }}
          labelOffset={218}
        />

        <Wires paths={['M 607 165 H 800', 'M 607 165 V 335', 'M 607 335 H 800']} />

        <EventStack at={{ x: 805, y: 168 }} name="question" payload="{ text }" depth={1} />
        <EventStack at={{ x: 805, y: 338 }} name="answer" payload="{ text }" depth={1} />
        <Agent at={{ x: 607, y: 165 }} name="planner" />
        <Token id="outline" at={{ x: 607, y: 250 }} label="outline" visible />
        <Agent at={{ x: 607, y: 335 }} name="writer" active />
      </div>
      <OgCopy sub="Open-source TypeScript libraries">
        Build, test
        <br />
        and trace
        <br />
        AI agents.
      </OgCopy>
    </Frame>
  );
}

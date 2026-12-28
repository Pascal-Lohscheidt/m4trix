import { Frame } from '../lib';
import { MarkChannels } from '../lib/brand/MarkChannels';
import { OgCopy } from '../lib/brand/OgCopy';
import type { SceneProps } from './manifest';

/** The website's accent for each package. The headline names what the colors in the mark are. */
const TONE = { agents: '#38bdf8', evals: '#34d399', tracing: '#a78bfa' };

/** Link preview for every docs page: the three docs tabs as the three strokes of the mark. */
export function OgDocs({ meta }: SceneProps) {
  return (
    <Frame width={meta.width} height={meta.height} theme="dark">
      <div style={{ position: 'absolute', left: 614, top: 36 }}>
        <MarkChannels
          size={580}
          tones={{ top: TONE.agents, right: TONE.evals, left: TONE.tracing }}
        />
      </div>
      <OgCopy section="Docs" sub="Guides, examples and API reference">
        <span style={{ color: TONE.agents }}>Agents</span>,
        <br />
        <span style={{ color: TONE.evals }}>evals</span> and
        <br />
        <span style={{ color: TONE.tracing }}>tracing</span>.
      </OgCopy>
    </Frame>
  );
}

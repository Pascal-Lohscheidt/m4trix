import { findFigure } from 'docs-visual-gen/figures';
import { figureComponents, ScaledFrame } from 'docs-visual-gen/lib';
import { GraphicFrame } from './GraphicFrame';

/**
 * `<Visual name="tool-loop" />`: a figure of `docs-visual-gen/src/lib/figures`, drawn in the page
 * and so in its theme. The `.md` of the page has the `alt` of the figure instead.
 */
export function Visual({ name }: { name: string }) {
  const figure = findFigure(name);
  const Content = figureComponents[figure.name];
  return (
    <GraphicFrame label="diagram" aspect={figure.width / figure.height}>
      <figure className="docs-run-figure docs-visual not-prose">
        <ScaledFrame
          width={figure.width}
          height={figure.height}
          theme="auto"
          upscale
          wrapperClassName="docs-run-canvas"
          role="img"
          aria-label={figure.alt}
        >
          <Content />
        </ScaledFrame>
      </figure>
    </GraphicFrame>
  );
}

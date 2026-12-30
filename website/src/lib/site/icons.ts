import { siClaude, siGithub, siModelcontextprotocol, siPostgresql } from 'simple-icons';

/**
 * The drawings on the tiles and in the text, as data: the server renders them with
 * `components/site/Icon.tsx`, and motion code builds the same tiles in the browser (`tiles.ts`).
 *
 * The line icons are from Lucide (https://lucide.dev, ISC License, Copyright (c) Lucide Icons and
 * Contributors), the logos from Simple Icons (CC0).
 */

type Shape = [tag: 'path' | 'circle' | 'ellipse' | 'rect', attributes: Record<string, string>];

export interface Icon {
  viewBox: string;
  /** Width of the line. Without it the shapes are filled. */
  line?: number;
  shapes: Shape[];
}

const path = (d: string): Shape => ['path', { d }];
const line = (shapes: Shape[], width = 1.75): Icon => ({
  viewBox: '0 0 24 24',
  line: width,
  shapes,
});
const logo = (icon: { path: string }): Icon => ({
  viewBox: '0 0 24 24',
  shapes: [path(icon.path)],
});

export const ICONS = {
  // the steps of a run
  model: logo(siClaude),
  find: line([path('m21 21-4.34-4.34'), ['circle', { cx: '11', cy: '11', r: '8' }]]),
  refund: line([path('M18.5 6.2A7.6 7.6 0 1 0 18.5 17.8M3 10.2h10.5M3 13.8h9')], 2.2),
  answer: line([
    path(
      'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
    ),
  ]),
  // m4trix (the same mark as `PinwheelMark` in docs-visual-gen)
  mark: {
    viewBox: '8 6 84 84',
    line: 8.5,
    shapes: [
      path(
        'M73.383 23.5L54.5 12.598A9 9 0 0 0 45.5 12.598L27.613 22.925A8.17 8.17 0 0 0 27.613 37.075L39.868 44.15',
      ),
      path(
        'M15.359 43L15.359 64.804A9 9 0 0 0 19.859 72.598L37.746 82.925A8.17 8.17 0 0 0 50 75.85L50 61.7',
      ),
      path(
        'M61.258 83.5L80.141 72.598A9 9 0 0 0 84.641 64.804L84.641 44.15A8.17 8.17 0 0 0 72.387 37.075L60.132 44.15',
      ),
    ],
  },
  // tools and things
  github: logo(siGithub),
  mcp: logo(siModelcontextprotocol),
  pg: logo(siPostgresql),
  bot: line([
    path('M12 8V4H8'),
    ['rect', { width: '16', height: '12', x: '4', y: '8', rx: '2' }],
    path('M2 14h2'),
    path('M20 14h2'),
    path('M15 13v2'),
    path('M9 13v2'),
  ]),
  clock: line([['circle', { cx: '12', cy: '12', r: '10' }], path('M12 6v6l4 2')]),
  db: line([
    ['ellipse', { cx: '12', cy: '5', rx: '9', ry: '3' }],
    path('M3 5v14a9 3 0 0 0 18 0V5'),
    path('M3 12a9 3 0 0 0 18 0'),
  ]),
  file: line([
    path(
      'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z',
    ),
    path('M14 2v5a1 1 0 0 0 1 1h5'),
    path('M10 9H8'),
    path('M16 13H8'),
    path('M16 17H8'),
  ]),
  folder: line([
    path(
      'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
    ),
  ]),
  hook: line([
    path('M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2'),
    path('m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06'),
    path('m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8'),
  ]),
  repeat: line([
    path('m17 2 4 4-4 4'),
    path('M3 11v-1a4 4 0 0 1 4-4h14'),
    path('m7 22-4-4 4-4'),
    path('M21 13v1a4 4 0 0 1-4 4H3'),
  ]),
  term: line([path('M12 19h8'), path('m4 17 6-6-6-6')]),
  test: line([
    path('M9 2v17.5A2.5 2.5 0 0 1 6.5 22 2.5 2.5 0 0 1 4 19.5V2'),
    path('M20 2v17.5a2.5 2.5 0 0 1-2.5 2.5 2.5 2.5 0 0 1-2.5-2.5V2'),
    path('M3 2h7'),
    path('M14 2h7'),
    path('M9 16H4'),
    path('M20 16h-5'),
  ]),
  wrench: line([
    path(
      'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z',
    ),
  ]),
  ok: line([path('M5 12.5l4.6 4.6L19 7.6')], 3),
  no: line([path('M6.5 6.5l11 11M17.5 6.5l-11 11')], 3),
} satisfies Record<string, Icon>;

export type IconName = keyof typeof ICONS;

/** The attributes of the `<svg>` of an icon, as they are written in HTML. */
export function svgAttributes({ viewBox, line }: Icon): Record<string, string> {
  return line
    ? {
        viewBox,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': String(line),
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }
    : { viewBox, fill: 'currentColor' };
}

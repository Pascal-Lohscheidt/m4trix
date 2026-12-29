import type { CSSProperties, ReactNode } from 'react';
import { type Box, boxStyle, Centered, type Point } from '../geometry';
import './figures.css';

/** Small text on the canvas. `at` is its middle line, at the edge that `align` names. */
export function Caption({
  at,
  align = 'center',
  strong = false,
  width,
  children,
}: {
  at: Point;
  align?: 'left' | 'center' | 'right';
  strong?: boolean;
  /** Breaks lines at this width. Without it the text stays on one line. */
  width?: number;
  children: ReactNode;
}) {
  const shift = { left: '0', center: '-50%', right: '-100%' }[align];
  return (
    <div
      className="dv-caption"
      data-strong={strong || undefined}
      style={
        {
          left: at.x,
          top: at.y,
          width,
          whiteSpace: width ? 'normal' : 'nowrap',
          textAlign: align,
          transform: `translate(${shift}, -50%)`,
        } as CSSProperties
      }
    >
      {children}
    </div>
  );
}

/** Number of a step that the text next to the figure explains. */
export function Step({ at, n }: { at: Point; n: number }) {
  return (
    <Centered at={at}>
      <span className="dv-step">{n}</span>
    </Centered>
  );
}

/** A small neumorphic part: a tool, a step of an agent, a service. */
export function Chip({
  at,
  icon,
  label,
  detail,
  tone,
}: {
  /** Without it the chip stands in the flow of its parent. */
  at?: Point;
  icon?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  tone?: 'agent' | 'rose' | 'mint';
}) {
  const chip = (
    <div className="dv-chip" data-tone={tone}>
      {icon ? <span className="dv-chip-icon">{icon}</span> : null}
      <span className="dv-chip-text">
        <span className="dv-chip-label">{label}</span>
        {detail ? <span className="dv-chip-detail">{detail}</span> : null}
      </span>
    </div>
  );
  return at ? <Centered at={at}>{chip}</Centered> : chip;
}

/** A group of parts that belong together: `glass` like a network, tinted and dashed like a channel. */
export function Region({ box, tone }: { box: Box; tone: 'glass' | 'sand' | 'mint' }) {
  return <div className="dv-region" data-tone={tone} style={boxStyle(box)} />;
}

/** A run on a time axis. */
export function RunBar({
  box,
  label,
  run,
  end = 'done',
}: {
  box: Box;
  label: string;
  run: 1 | 2;
  /** `cut`: it was stopped before it was done. */
  end?: 'done' | 'cut';
}) {
  return (
    <div className="dv-run-bar" data-run={run} data-end={end} style={boxStyle(box)}>
      {label}
    </div>
  );
}

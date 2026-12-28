import { pinwheelHooks } from './marks';

type Hook = keyof ReturnType<typeof pinwheelHooks>;

/** Strokes this wide need more room between them than the flat mark. */
const HOOKS = pinwheelHooks(15, 13);

/**
 * SVG has no gradient along a path. The light fades in by stacking this many faint strokes,
 * each starting a little further along (path length is normalized to 100).
 */
const FADE = Array.from({ length: 56 }, (_, i) => 8 + i);

/**
 * The m4trix mark for a dark `<Frame>`, drawn in the kit's neumorphic material: three raised
 * channels, each with light running through it towards the center in its own tone.
 */
export function MarkChannels({ size, tones }: { size: number; tones: Record<Hook, string> }) {
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: 'block', overflow: 'visible' }}
      aria-hidden="true"
    >
      <defs>
        <filter id="dv-mark-shadow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.8" />
        </filter>
        <filter id="dv-mark-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="1.5" />
        </filter>
        <linearGradient
          id="dv-mark-surface"
          gradientUnits="userSpaceOnUse"
          x1="15"
          y1="10"
          x2="85"
          y2="90"
        >
          <stop offset="0" stopColor="#2f2f37" />
          <stop offset="1" stopColor="#1a1a1f" />
        </linearGradient>
      </defs>
      {(['top', 'right', 'left'] as const).map((hook) => (
        <LitHook key={hook} d={HOOKS[hook]} tone={tones[hook]} />
      ))}
    </svg>
  );
}

function LitHook({ d, tone }: { d: string; tone: string }) {
  return (
    <g>
      {/* Raised body: soft shadow and light, a hairline rim, the surface. */}
      <g strokeWidth="12.4">
        <path
          d={d}
          stroke="#000"
          strokeOpacity="0.8"
          filter="url(#dv-mark-shadow)"
          transform="translate(1.4 2.8)"
        />
        <path
          d={d}
          stroke="#fff"
          strokeOpacity="0.07"
          filter="url(#dv-mark-glow)"
          transform="translate(-1.1 -1.3)"
        />
      </g>
      <path d={d} stroke="#3b3b45" strokeWidth="12.2" transform="translate(-0.12 -0.18)" />
      <path d={d} stroke="#121216" strokeWidth="12.2" transform="translate(0.14 0.22)" />
      <path d={d} stroke="url(#dv-mark-surface)" strokeWidth="12" />

      {/* Groove pressed into it. */}
      <path d={d} stroke="#0c0c0f" strokeWidth="5.8" transform="translate(-0.08 -0.12)" />
      <path d={d} stroke="#2f2f38" strokeWidth="5.6" transform="translate(0.1 0.16)" />
      <path d={d} stroke="#101014" strokeWidth="5.5" />

      {/* Light: dim along the whole groove, a glow around the bright end, then the fade. */}
      <path d={d} stroke={tone} strokeOpacity="0.28" strokeWidth="2.8" />
      <path
        d={d}
        pathLength={100}
        stroke={tone}
        strokeOpacity="0.85"
        strokeWidth="3.8"
        strokeDasharray="60 200"
        strokeDashoffset="-42"
        filter="url(#dv-mark-glow)"
      />
      {FADE.map((from) => (
        <path
          key={from}
          d={d}
          pathLength={100}
          stroke={tone}
          strokeOpacity="0.055"
          strokeWidth="2.8"
          strokeDasharray={`${102 - from} 200`}
          strokeDashoffset={-from}
        />
      ))}
    </g>
  );
}

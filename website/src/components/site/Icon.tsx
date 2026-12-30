import { ICONS, type IconName, svgAttributes } from '@/lib/site/icons';
import type { TileLook } from '@/lib/site/tiles';
import { vars } from './vars';

/** A drawing from `lib/site/icons.ts` in the colour of the text around it. */
export function Icon({ name, size }: { name: IconName; size?: number }) {
  const icon = ICONS[name];
  const attributes = svgAttributes(icon);
  return (
    <svg
      viewBox={attributes.viewBox}
      width={size}
      height={size}
      fill={attributes.fill}
      stroke={attributes.stroke}
      strokeWidth={attributes['stroke-width']}
      strokeLinecap={icon.line ? 'round' : undefined}
      strokeLinejoin={icon.line ? 'round' : undefined}
      className="shrink-0"
      aria-hidden="true"
    >
      {icon.shapes.map(([Shape, shape]) => (
        <Shape key={Object.values(shape).join()} {...shape} />
      ))}
    </svg>
  );
}

/** A step of a run, or the mark of a tool, as a small key. `createTile` makes the same in the browser. */
export function Tile({
  icon,
  look = '',
  size,
}: {
  icon: IconName;
  look?: TileLook;
  size?: string;
}) {
  return (
    <span
      className={`tile ${look}`.trim()}
      style={size ? vars({ '--s': size }) : undefined}
      aria-hidden
    >
      <Icon name={icon} />
    </span>
  );
}

/** A place where a travelling tile rests, turned by `turn` degrees. */
export function Dock({
  turn,
  className = '',
  children,
}: {
  turn?: number;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <span
      className={`dock ${className}`.trim()}
      data-r={turn}
      style={turn === undefined ? undefined : vars({ '--r': `${turn}deg` })}
    >
      {children}
    </span>
  );
}

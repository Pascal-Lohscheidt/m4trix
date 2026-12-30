import { AGENTS, type ShopAgent } from '@/lib/site/shop';

const AREAS = [...new Set(AGENTS.map((agent) => agent.area))];
const angleOf = (area: string) => (AREAS.indexOf(area) / AREAS.length) * Math.PI * 2 - Math.PI / 2;
const point = (angle: number, radius: number) => [
  Number((Math.cos(angle) * radius).toFixed(1)),
  Number((Math.sin(angle) * radius).toFixed(1)),
];

/** `triage` in the middle, around it the agents it wakes up, and around them all others. */
function place(agent: ShopAgent): { angle: number; radius: number } {
  const first = agent.on === 'asked';
  const row = AGENTS.filter(
    (other) => other.area === agent.area && (other.on === 'asked') === first,
  );
  const i = row.indexOf(agent);
  const middle = (row.length - 1) / 2;
  const angle = angleOf(agent.area) + (i - middle) * (first ? 0.2 : 0.092);
  if (first) return { angle, radius: 142 };
  return { angle, radius: i % 2 ? 214 : 238 };
}

const PLACES = new Map(AGENTS.map((agent) => [agent.id, place(agent)]));

const DOTS = AGENTS.map(({ id, from }) => {
  const { angle, radius } = PLACES.get(id) ?? { angle: 0, radius: 0 };
  const source = PLACES.get(from);
  const [x, y] = point(angle, radius);
  return {
    id,
    x,
    y,
    line: `M${source ? point(source.angle, source.radius) : '0,0'}L${x},${y}`,
    transform: `translate(${x} ${y}) rotate(${((angle * 180) / Math.PI).toFixed(1)})`,
  };
});

const LABELS = AREAS.map((area) => {
  const [x = 0, y = 0] = point(angleOf(area), 274);
  return { area, x, y: y + 5 };
});

/** The shop with 100 agents, as squares or dots. The `motion/network.ts` of a page lights them up. */
export function AgentMap({ round = false }: { round?: boolean }) {
  return (
    <svg
      viewBox="-300 -300 600 600"
      role="img"
      aria-label="A map of the agents: triage in the middle, ten topics around it"
    >
      {DOTS.map(({ id, line }) => (
        <path key={id} d={line} />
      ))}
      {DOTS.map(({ id, x, y, transform }) =>
        round ? (
          <circle key={id} cx={x} cy={y} r="7.5">
            <title>{id}</title>
          </circle>
        ) : (
          <rect key={id} x="-8" y="-8" width="16" height="16" rx="4.6" transform={transform}>
            <title>{id}</title>
          </rect>
        ),
      )}
      {round ? (
        <circle className="tri" r="28" />
      ) : (
        <rect className="tri" x="-30" y="-30" width="60" height="60" rx="16" />
      )}
      <text className="tri" y="5">
        triage
      </text>
      {LABELS.map(({ area, x, y }) => (
        <text key={area} data-area={area} x={x} y={y}>
          {area}
        </text>
      ))}
    </svg>
  );
}

import { animate, stagger } from 'animejs';
import type { Kit } from '@/lib/site/kit';
import { SPEED } from '../benchmarks';

/** The bars of the first test grow as fast as the runs were. */
export function startBenchmarks(kit: Kit) {
  const again = kit.$('.race .btn');
  if (kit.still) {
    again.hidden = true;
    return;
  }

  const race = kit.$('.race .rows');
  const bars = kit.$$('.race .bar-track i');
  const values = kit.$$('.race .bar-value');
  const times = SPEED.flatMap(({ without, withTracing }) => [without, withTracing]);
  const write = (i: number, ms: number) => {
    const value = values[i];
    if (value) value.textContent = `${Math.round(ms).toLocaleString('en')} ms`;
  };
  const go = () => {
    bars.forEach((bar, i) => {
      const time = times[i] ?? 0;
      animate(bar, {
        scaleX: [0, 1],
        duration: time,
        ease: 'linear',
        onUpdate: ({ progress }) => write(i, time * progress),
        onComplete: () => write(i, time),
      });
    });
  };
  again.addEventListener('click', go, { signal: kit.signal });
  kit.seen(race, go, 0.6);

  for (const selector of ['.kill', '.list']) {
    const rows = kit.$$(`${selector} .bar-track`);
    for (const row of rows) row.style.transform = 'scaleX(0)';
    kit.seen(
      kit.$(selector),
      () => {
        animate(rows, { scaleX: [0, 1], duration: 900, delay: stagger(90), ease: 'outExpo' });
      },
      0.4,
    );
  }
}

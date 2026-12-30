import { animate, type JSAnimation } from 'animejs';
import { clamp, easeOut, element, type Kit } from '@/lib/site/kit';
import { createHeap } from '@/lib/site/tiles';

const REASONS = [
  'killed',
  'replaced by a deploy',
  'out of memory',
  'scaled down',
  'killed again',
  'host went away',
];
/** In which steps the server dies, for one run after the other. */
const PLANS = [
  [1, 3],
  [0, 2, 3],
  [1, 2],
  [2, 3],
  [0, 3],
];
const STEPS = 5;

/**
 * The first screen: one run goes through its five steps, and the servers under it die. The tiles
 * stay in the air until the next server is there. A drawing: the wait is shorter than in reality.
 */
export function startRun(kit: Kit) {
  const { $ } = kit;
  const yard = $('.yard');
  const run = $('.run');
  const tiles = kit.$$('.run .tile');
  const answer = $('.bub');
  const count = $('.cnt');
  const hint = $('.yard .hint');

  let phase: 'work' | 'air' | 'done' = 'work';
  /** Seconds in this phase. */
  let time = 0;
  let step = 0;
  let plan = [...(PLANS[0] ?? [])];
  let lost = 0;
  let answered = 0;
  /** The server under the run. Null while there is none. */
  let server: HTMLButtonElement | null = $<HTMLButtonElement>('.server');
  /** What to go on with when the next server is there. */
  let next: 'work' | 'air' | 'done' = 'work';
  let hadFocus = false;
  let arriving: JSAnimation | undefined;

  const newServer = (number: number) => {
    const el = element('button', 'server', `<b>Server ${number}</b><span>running</span>`);
    el.type = 'button';
    el.setAttribute('aria-label', `Kill server ${number}`);
    run.before(el);
    return el;
  };
  const write = () => {
    count.textContent = `${answered} ${answered === 1 ? 'answer' : 'answers'}, ${lost} ${lost === 1 ? 'server' : 'servers'} lost`;
    tiles.forEach((tile, i) => {
      tile.classList.toggle('on', i < step);
      tile.classList.toggle('n', i === step && phase === 'work');
    });
  };

  if (kit.still) {
    // the run is done, and three servers lie on the floor
    step = STEPS;
    answered = 1;
    lost = 3;
    server?.remove();
    newServer(4).disabled = true;
    const fallen = [
      { reason: 0, left: '2%', bottom: '0px', rotate: '-7deg' },
      { reason: 1, left: '52%', bottom: '0px', rotate: '5deg' },
      { reason: 2, left: '28%', bottom: '84px', rotate: '-3deg' },
    ];
    fallen.forEach(({ reason, ...place }, i) => {
      const el = newServer(i + 1);
      el.classList.add('dead', 'flat');
      el.disabled = true;
      setReason(el, REASONS[reason]);
      Object.assign(el.style, { ...place, top: 'auto', margin: '0' });
    });
    answer.classList.add('in');
    hint.hidden = true;
    write();
    return;
  }

  const heap = createHeap(kit, yard, { max: kit.wide ? 6 : 4 });
  const die = (reason = REASONS[lost % REASONS.length]) => {
    const el = server;
    if (!el || !heap) return;
    server = null;
    arriving?.pause();
    hadFocus = document.activeElement === el;
    const at = el.getBoundingClientRect();
    const box = yard.getBoundingClientRect();
    const side = lost % 2 ? 1 : -1;
    el.classList.add('dead');
    el.tabIndex = -1;
    el.setAttribute('aria-hidden', 'true');
    setReason(el, reason);
    heap.add(
      {
        el,
        x: at.left - box.left + at.width / 2,
        y: at.top - box.top + at.height / 2,
        w: el.offsetWidth,
        h: el.offsetHeight,
        s1: 0.74,
      },
      {
        vx: side * (5 + ((lost * 1.7) % 4)),
        vy: 1,
        va: side * (0.03 + ((lost * 0.37) % 1) * 0.05),
        a: -0.04,
      },
    );
    lost++;
    // the tiles may still be in the air from the last one
    if (phase !== 'air') next = phase;
    time = phase === 'air' ? 0.3 : 0;
    phase = 'air';
    write();
  };

  yard.addEventListener(
    'click',
    (event) => {
      const el = (event.target as Element).closest('.server');
      if (!server || el !== server) return;
      hint.classList.add('off');
      die('killed by you');
    },
    { signal: kit.signal },
  );

  const work = () => {
    const tile = tiles[step];
    if (!tile) return;
    tile.style.translate = `0 ${(-5 * Math.abs(Math.sin(time * 7))).toFixed(1)}px`;
    if (plan[0] === step && time > 0.7) {
      plan.shift();
      tile.style.translate = '';
      die();
    } else if (time > 1.15) {
      tile.style.translate = '';
      time = 0;
      step++;
      if (step === STEPS) {
        phase = 'done';
        answered++;
        answer.classList.add('in');
      }
      write();
    }
  };

  const fly = () => {
    if (!server && time > 0.75) {
      server = newServer(lost + 1);
      if (hadFocus) server.focus({ preventScroll: true });
      arriving = animate(server, {
        x: [Math.min(520, innerWidth * 0.7), 0],
        rotate: ['27deg', '0deg'],
        opacity: { from: 0, to: 1, duration: 160 },
        duration: 620,
        ease: 'outBack(1.1)',
      });
    }
    const up = -34 * easeOut(clamp(time / 0.3)) + 2.5 * Math.sin(time * 9);
    const down = -34 * (1 - clamp((time - 1.3) / 0.16));
    run.style.setProperty('--y', `${(time < 1.3 ? up : down).toFixed(1)}px`);
    tiles.forEach((tile, i) => {
      tile.style.translate = '';
      tile.style.rotate = time < 1.4 ? `${(Math.sin(time * 8 + i * 1.3) * 5).toFixed(1)}deg` : '';
    });
    if (time > 1.5) {
      run.style.setProperty('--y', '0px');
      time = 0;
      phase = next;
      write();
    }
  };

  write();
  kit.loop(yard, (_, elapsed) => {
    time += elapsed;
    if (phase === 'work') work();
    else if (phase === 'air') fly();
    else if (time > 3.4) {
      answer.classList.remove('in');
      step = 0;
      time = 0;
      phase = 'work';
      plan = [...(PLANS[answered % PLANS.length] ?? [])];
      write();
    }
  });
}

const setReason = (server: HTMLElement, reason = '') => {
  const label = server.querySelector('span');
  if (label) label.textContent = reason;
};

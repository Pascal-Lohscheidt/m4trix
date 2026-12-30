import { clamp, type Kit, NAV_HEIGHT } from '@/lib/site/kit';
import { rising, type Traveller, travel } from '@/lib/site/tiles';

/** When each step stands in its lane, as parts of the way through the section. */
const ARRIVES: [from: number, to: number][] = [
  [0.03, 0.12],
  [0.13, 0.22],
  [0.23, 0.32],
  [0.33, 0.42],
  [0.76, 0.86],
];
const REFUND = 3;

/**
 * One run of five steps falls through the page: from the first screen onto the stacks, into the
 * server that dies, to the floor, and into the lanes. There the refund is cut off on server 1 and
 * done on server 2.
 */
export function startStory(kit: Kit) {
  const { $, $$, still, wide } = kit;
  const hero = $$('.rack > .dock');
  const stacks = $$('.stacks .dock');
  const inVictim = $$('.victim .dock');
  const floor = $$('.floor .dock');
  const lane = $$('.lanes .dock');
  const section = $('.handover');
  const lanes = $('.lanes');
  const gap = $('.gap');
  const silence = $('.gap b');
  const victim = $('.victim');
  const victimState = $('.victim p span');
  const steps = $$('.st');
  const [asked, answered] = $$('.msg');

  /** How far the reader is through the lanes, which stay on the screen meanwhile. */
  const through = () =>
    (section.getBoundingClientRect().top - NAV_HEIGHT) /
    -Math.max(1, section.offsetHeight - innerHeight + NAV_HEIGHT);
  const between = (from: number, to: number) => () => (through() - from) / (to - from);

  const run = hero.map<Traveller>((dock, i) => {
    const side = i % 2 ? 1 : -1;
    const at = (docks: HTMLElement[], index: number) => docks[index] as HTMLElement;
    const last = at(lane, i > REFUND ? i + 1 : i);
    const [from, to] = ARRIVES[i] ?? [0, 1];
    const traveller: Traveller = {
      el: dock.firstElementChild as HTMLElement,
      docks: [dock, at(stacks, i), at(inVictim, i), at(floor, i), last],
      legs: [
        rising(at(stacks, i), 1.62 + (i % 3) * 0.05, 0.86),
        rising(at(inVictim, i), 1.4 - i * 0.04, 0.62),
        rising(at(floor, i), 1.2 - i * 0.05, 0.8 - i * 0.02),
        wide ? between(from, to) : rising(last, 1.02, 0.74),
      ],
      spin: [side, -side, side, 0, 0],
      place: 0,
    };
    if (i === REFUND) {
      const again = at(lane, REFUND + 1);
      traveller.docks.push(again);
      traveller.legs.push(wide ? between(0.64, 0.74) : rising(again, 1, 0.72));
    }
    return traveller;
  });
  travel(kit, run);

  const paint = () => {
    const p = still ? 1 : wide ? through() : 0;
    const top = (el: Element | undefined) => (el?.getBoundingClientRect().top ?? 0) / innerHeight;
    const passed = (part: number, el: Element | undefined, line: number) =>
      still || (wide ? p > part : top(el) < line);

    // the server tips over when it is in the upper part of the screen
    const box = victim.getBoundingClientRect();
    const tip = still ? 0 : clamp((0.42 - (box.top + box.height / 2) / innerHeight) / 0.36);
    victim.style.transform = `rotate(${(-4 + tip * tip * 34).toFixed(2)}deg) translateY(${(tip * tip * 40).toFixed(1)}px)`;
    victim.classList.toggle('dead', tip > 0.02);
    victimState.textContent = tip > 0.02 ? 'killed' : 'step 4 of 5';

    const dead = passed(0.47, gap, 0.86);
    const place = (i: number) => (still ? 9 : (run[i]?.place ?? 0));
    run.forEach(({ el }, i) => {
      const refunded = i === REFUND && place(i) >= 5;
      const cut = i === REFUND && dead && place(i) >= 4 && place(i) < 5;
      el.classList.toggle('on', i < REFUND || refunded || (i > REFUND && place(i) >= 4));
      el.classList.toggle('x', cut);
    });
    lanes.classList.toggle('dead', dead);
    lane[REFUND]?.classList.toggle('lost', dead);

    steps.forEach((step, k) => {
      const second = k === REFUND + 1;
      const at = place(k > REFUND ? k - 1 : k) - (second ? 1 : 0);
      step.classList.toggle('in', at >= 3.6);
      step.classList.toggle('go', at >= 3.98);
    });
    asked?.classList.toggle('in', passed(-0.12, asked, 0.85));
    answered?.classList.toggle('in', passed(0.9, answered, 0.85));
    gap.classList.toggle('in', passed(0.49, gap, 0.82));
    const waited = still ? 1 : clamp(wide ? (p - 0.5) / 0.12 : (0.82 - top(gap)) / 0.2);
    silence.textContent = `${Math.round(waited * 30)} s`;
  };
  if (still) paint();
  else kit.frame(paint);
}

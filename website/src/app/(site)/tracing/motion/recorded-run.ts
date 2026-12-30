import { animate, type JSAnimation } from 'animejs';
import { clamp, type Kit } from '@/lib/site/kit';
import { ANSWERED, END, FACTS, MOMENTS, STEPS, TIMEOUT } from '../recorded-run';

/** The buttons under the tape: where they go, and which moment they show. */
const JUMPS = [
  { to: TIMEOUT + 5, moment: 3 },
  { to: 2050, moment: 4 },
  { to: END, moment: 6 },
];
const KEYS: Record<string, number> = { ArrowLeft: -50, ArrowRight: 50, Home: -END, End: END };

/** A recorded run that the reader can rewind, and what Claude Code says about it. */
export function startRecordedRun(kit: Kit) {
  const { $, $$, signal } = kit;
  const tape = $('.tape');
  const tracks = $('.tracks');
  const bars = $$('.tracks .b');
  const facts = $$('.knew dd');
  const jumps = $$('.trace-controls button');
  const what = $('.what');

  let at = END;
  let moment = -1;
  let running: JSAnimation | undefined;

  const show = (ms: number) => {
    at = clamp(ms, 0, END);
    tape.style.setProperty('--x', String((at / END) * 100));
    tape.setAttribute('aria-valuenow', String(Math.round(at)));
    tape.setAttribute('aria-valuetext', `${Math.round(at)} milliseconds`);
    $('.needle b').textContent = `${(at / 1000).toFixed(2)} s`;

    STEPS.forEach(({ from, to }, i) => {
      const bar = bars[i];
      const name = bar?.firstElementChild as HTMLElement | null | undefined;
      if (!bar || !name) return;
      const done = clamp((at - from) / (to - from));
      bar.style.setProperty('--p', String(done * 100));
      bar.classList.toggle('thin', bar.offsetWidth < name.offsetWidth + 18);
      bar.classList.toggle('on', done * bar.offsetWidth > name.offsetWidth + 16);
    });
    FACTS.forEach(({ from, text, old }, i) => {
      const known = at >= from;
      const fact = facts[i];
      if (!fact) return;
      fact.textContent = known ? text : '';
      fact.classList.toggle('old', known && Boolean(old));
    });
    $('.bot').classList.toggle('gone', at < ANSWERED);

    const now = MOMENTS.findLastIndex(({ from }) => at >= from - 1);
    tape.classList.toggle('stop', Boolean(MOMENTS[now]?.failed));
    jumps.forEach((button, i) => {
      const active = JUMPS[i]?.moment === now;
      button.classList.toggle('now', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (now !== moment) {
      moment = now;
      describe(now);
    }
  };
  const describe = (index: number) => {
    const { title = '', text = '', failed = false } = MOMENTS[index] ?? {};
    const last = index === MOMENTS.length - 1;
    what.innerHTML = [
      failed ? `<span class="no">${title}</span>` : title,
      `<small>${text}</small>`,
      last ? '<button type="button">Replay the timeout</button>' : '',
    ].join('');
  };

  const stop = () => running?.pause();
  const rewind = () => {
    stop();
    if (kit.still) {
      show(TIMEOUT + 5);
      return;
    }
    const player = { at };
    running = animate(player, {
      at: TIMEOUT + 5,
      duration: 2400,
      ease: 'inOutCubic',
      onUpdate: () => show(player.at),
    });
  };
  kit.clean(stop);

  what.addEventListener(
    'click',
    (event) => {
      if ((event.target as Element).closest('button')) rewind();
    },
    { signal },
  );
  jumps.forEach((button, i) => {
    button.addEventListener(
      'click',
      () => {
        stop();
        show(JUMPS[i]?.to ?? END);
      },
      { signal },
    );
  });
  const follow = (event: PointerEvent) => {
    stop();
    const box = tracks.getBoundingClientRect();
    show(((event.clientX - box.left) / box.width) * END);
  };
  tape.addEventListener(
    'pointerdown',
    (event) => {
      tape.setPointerCapture(event.pointerId);
      follow(event);
    },
    { signal },
  );
  tape.addEventListener(
    'pointermove',
    (event) => {
      if (tape.hasPointerCapture(event.pointerId)) follow(event);
    },
    { signal },
  );
  tape.addEventListener(
    'keydown',
    (event) => {
      const step = KEYS[event.key];
      if (!step) return;
      event.preventDefault();
      stop();
      show(at + step);
    },
    { signal },
  );
  kit.sized(tape, () => show(at));

  // the answer of the MCP tool comes line by line
  if (kit.still) return;
  const lines = $$('.out .l');
  for (const line of lines) line.style.visibility = 'hidden';
  kit.seen(
    $('.term'),
    () => {
      lines.forEach((line, i) => {
        kit.after(170 * (i + 1), () => {
          line.style.visibility = '';
        });
      });
    },
    0.5,
  );
}

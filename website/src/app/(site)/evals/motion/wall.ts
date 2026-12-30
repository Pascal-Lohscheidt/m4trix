import { escapeHtml } from '@/lib/site/code';
import { clamp, type Kit } from '@/lib/site/kit';
import { createHeap, createTile } from '@/lib/site/tiles';
import { answerTo, passes, QUESTIONS, type Question, REPETITIONS, textNumber } from '../answers';

const ARROWS: Record<string, [row: number, column: number]> = {
  ArrowRight: [0, 1],
  ArrowLeft: [0, -1],
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
};
const SHADES = ['0.74', '0.55', '0.9'];

/**
 * The first screen: 480 recorded answers. A switch adds a line to the prompt, and the answers
 * that are wrong then fall out of the wall. Click a cell or use the arrow keys to read one.
 */
export function startWall(kit: Kit) {
  const { $, signal } = kit;
  const wall = $('.wall');
  const line = $('.line');
  const answer = $('.ans');
  const rows = kit.$$('.wall .row');
  const cells = rows.map((row) => [...row.querySelectorAll<HTMLButtonElement>('.c')]);
  const all = cells.flat();

  /** With "Answer in one sentence." in the prompt. */
  let changed = false;
  let chosen = -1;

  const passed = (item: Question, i: number) => passes(item, answerTo(item, i, changed));
  /** Row and column of the cell with this number. */
  const placeOf = (cell: number) => [
    Math.floor(cell / REPETITIONS.length),
    cell % REPETITIONS.length,
  ];

  const read = (cell: number) => {
    const [row = 0, i = 0] = placeOf(cell);
    const item = QUESTIONS[row];
    if (!item) return;
    const before = all[chosen];
    if (before) {
      before.classList.remove('sel');
      before.tabIndex = -1;
    }
    chosen = cell;
    const el = all[cell];
    if (el) {
      el.classList.add('sel');
      el.tabIndex = 0;
    }

    const text = answerTo(item, i, changed);
    const checks = item.mustSay.map((words) =>
      text.includes(words)
        ? `<span><i class="tick"></i> says “${words}”</span>`
        : `<span class="no"><i class="tick x"></i> does not say “${words}”</span>`,
    );
    answer.innerHTML = [
      `<p class="q">${item.question} <span>Answer ${i + 1} of ${REPETITIONS.length}</span></p>`,
      `<p class="a">${marked(text, item.mustSay)}</p>`,
      `<p class="m">${checks.join('')}</p>`,
    ].join('');
  };
  const readNextFailure = (from: number) => {
    const next = all.findIndex((cell, i) => i > from && cell.classList.contains('bad'));
    const cell = next < 0 ? all.findIndex((el) => el.classList.contains('bad')) : next;
    if (cell >= 0) read(cell);
  };

  const paint = () => {
    let right = 0;
    let failing = 0;
    QUESTIONS.forEach((item, row) => {
      const good = REPETITIONS.filter((i) => passed(item, i)).length;
      right += good;
      if (good < REPETITIONS.length) failing++;
      rows[row]?.classList.toggle('off', good < REPETITIONS.length);
      const sum = rows[row]?.querySelector('em');
      if (sum) sum.textContent = String(good);
      cells[row]?.forEach((cell, i) => {
        const ok = passed(item, i);
        cell.classList.toggle('bad', !ok);
        cell.style.setProperty('--o', SHADES[textNumber(item, i, changed) % 3] ?? '');
        const result = ok ? 'passed' : 'failed';
        cell.setAttribute('aria-label', `${item.question}, answer ${i + 1}, ${result}`);
      });
    });
    $('.score b').textContent = String(right);
    $('.score em').textContent = `${failing} of ${QUESTIONS.length} questions fail. Exit code 1.`;
  };

  // the wrong answers fall out of the wall, and stay on the floor
  const box = $('.heap');
  const left = innerWidth < 1001 ? 0 : $('.board').offsetLeft - 20;
  const heap = createHeap(kit, box, { left });
  let visible = false;
  let round = 0;
  const drop = () => {
    if (!heap || !visible) return;
    heap.clear();
    const now = round;
    const size = kit.wide ? 36 : 24;
    const wrong = shuffled(all.filter((cell) => cell.classList.contains('bad')));
    const pause = wrong.length > 9 ? 26 : 170;
    wrong.forEach((cell, i) => {
      kit.after(60 + i * pause, () => {
        if (now !== round) return;
        const from = cell.getBoundingClientRect();
        const to = box.getBoundingClientRect();
        const el = createTile('no', 'x');
        el.style.setProperty('--s', `${size}px`);
        heap.add(
          {
            el,
            x: from.left - to.left + from.width / 2,
            y: from.top - to.top + from.height / 2,
            w: size,
            h: size * 1.08,
            s0: from.height / size,
          },
          {
            vx: (Math.random() - 0.5) * 5,
            vy: -3 - Math.random() * 2,
            va: (Math.random() - 0.5) * 0.2,
          },
        );
      });
    });
  };

  const show = () => {
    round++;
    line.setAttribute('aria-pressed', String(changed));
    paint();
    readNextFailure(-1);
    drop();
  };
  line.addEventListener(
    'click',
    () => {
      changed = !changed;
      show();
    },
    { signal },
  );
  $('.nextFail').addEventListener('click', () => readNextFailure(chosen), { signal });

  const cellOf = (event: Event) =>
    all.indexOf((event.target as Element).closest('.c') as HTMLButtonElement);
  const readTarget = (event: Event) => {
    const cell = cellOf(event);
    if (cell >= 0) read(cell);
  };
  wall.addEventListener('click', readTarget, { signal });
  wall.addEventListener('focusin', readTarget, { signal });
  wall.addEventListener(
    'keydown',
    (event) => {
      const way = ARROWS[event.key];
      const cell = cellOf(event);
      if (!way || cell < 0) return;
      event.preventDefault();
      const [row = 0, column = 0] = placeOf(cell);
      cells[clamp(row + way[0], 0, rows.length - 1)]?.[
        clamp(column + way[1], 0, REPETITIONS.length - 1)
      ]?.focus();
    },
    { signal },
  );

  show();
  kit.seen(
    wall,
    () => {
      visible = true;
      kit.after(500, drop);
    },
    0.3,
  );
}

function marked(text: string, words: string[]): string {
  let html = escapeHtml(text);
  for (const part of words)
    html = html.replace(escapeHtml(part), (found) => `<mark>${found}</mark>`);
  return html;
}

const shuffled = <T>(list: T[]) =>
  list
    .map((item) => ({ item, order: Math.random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item);

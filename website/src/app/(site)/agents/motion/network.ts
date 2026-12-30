import { drawChart } from '@/lib/site/chart';
import { highlight } from '@/lib/site/code';
import { clamp, type Kit } from '@/lib/site/kit';
import {
  AGENTS,
  agentCode,
  type DiffLine,
  diffLines,
  fileOf,
  type Library,
  sharedCode,
} from '@/lib/site/shop';

const LIBRARIES: Library[] = ['m4', 'lg'];
const COUNTS = Array.from({ length: 97 }, (_, i) => i + 4);

/** The agents of a shop of this size, without triage, which is always there. */
const shopOf = (agents: number) => AGENTS.slice(0, agents - 1);

/** How the files that all agents share change with the newest agent. */
function changes(library: Library, agents: number): [file: string, lines: DiffLine[]][] {
  const before = sharedCode[library](shopOf(agents - 1));
  const after = sharedCode[library](shopOf(agents));
  return Object.entries(after)
    .map(([file, code]): [string, DiffLine[]] => [file, diffLines(before[file] ?? '', code)])
    .filter(([, lines]) => lines.some(([sign]) => sign !== ' '));
}
const countSigns = (lines: DiffLine[], sign: string) =>
  lines.filter((line) => line[0] === sign).length;

/** Changed lines in existing files, added up since the third agent. `git diff` counts the same. */
function changedLines(library: Library): Map<number, number> {
  let sum = 0;
  const sums = new Map([[3, 0]]);
  for (const agents of COUNTS) {
    for (const [, lines] of changes(library, agents)) {
      sum += countSigns(lines, '+') + countSigns(lines, '-');
    }
    sums.set(agents, sum);
  }
  return sums;
}

const SIGN_CLASS = { '+': 'l add', '-': 'l del', ' ': 'l' };
const lineHtml = ([sign, line]: DiffLine) =>
  `<span class="${SIGN_CLASS[sign]}">${highlight(line) || ' '}</span>`;
const plainHtml = (code: string) =>
  `<pre class="code">${code
    .split('\n')
    .map((line) => lineHtml([' ', line]))
    .join('')}</pre>`;
const fileHtml = (name: string, code: string) => `<p class="fname">${name}</p>${code}`;

/** Only the changed lines, with one line around them, so that a reader sees where they go. */
function diffHtml(lines: DiffLine[]): string {
  let html = '';
  let skipping = false;
  lines.forEach((line, i) => {
    const near = lines.slice(Math.max(0, i - 1), i + 2).some(([sign]) => sign !== ' ');
    if (near) html += lineHtml(line);
    else if (!skipping) html += '<span class="l gap">…</span>';
    skipping = !near;
  });
  return `<pre class="code diffed">${html}</pre>`;
}

/** Add agents, leave the rest alone: from 3 to 100 agents, in m4trix and in LangGraph. */
export function startNetwork(kit: Kit) {
  const { $, $$, signal } = kit;
  const slider = $<HTMLInputElement>('#network-size');
  const playButton = $('.ctl .btn');
  const lines = $$<SVGPathElement>('.map path');
  const dots = $$<SVGCircleElement>('.map circle:not(.tri)');
  const areas = $$<SVGTextElement>('.map [data-area]');
  const files = $$('.changed-files');
  const captions = $$('.libraries small');
  const sums = { m4: changedLines('m4'), lg: changedLines('lg') };

  let agents = 0;
  let everything = false;
  let playing: ReturnType<typeof setInterval> | undefined;
  let late = 0;
  const stop = () => {
    clearInterval(playing);
    playing = undefined;
    playButton.textContent = 'Play';
  };
  kit.clean(() => {
    clearInterval(playing);
    cancelAnimationFrame(late);
  });

  const chart = drawChart(kit, $('.curve .c'), {
    series: [
      { name: 'LangGraph', color: '#d9772f', points: [...sums.lg] },
      { name: 'm4trix', color: '#2a9fd6', points: [...sums.m4] },
    ],
    x: [3, 100],
    yMax: 400,
    xTicks: [3, 25, 50, 75, 100],
    yTicks: [0, 100, 200, 300, 400],
    unit: ' lines',
    xName: 'agents',
    height: 340,
    onPick(x) {
      stop();
      show(x);
    },
  });

  const writeCode = () => {
    const shop = shopOf(agents);
    const newest = shop.at(-1);
    if (!newest) return;
    const registration = sharedCode
      .m4(shop)
      ['network.ts']?.split('\n')
      .find((line) => line.includes(`registerAgent(${newest.id})`));
    $('.registration pre').innerHTML = (registration ?? '')
      .trim()
      .replaceAll(').', ')\n  .')
      .split('\n')
      .map(highlight)
      .join('\n');

    LIBRARIES.forEach((library, i) => {
      const box = files[i];
      const caption = captions[i];
      if (!box || !caption) return;
      if (everything) {
        const all = Object.entries(sharedCode[library](shop));
        box.innerHTML = all.map(([name, code]) => fileHtml(name, plainHtml(code))).join('');
        const count = all.reduce((sum, [, code]) => sum + code.split('\n').length, 0);
        caption.textContent = `${count} lines`;
      } else {
        const changed = changes(library, agents);
        const total = (sign: string) =>
          changed.reduce((sum, [, diff]) => sum + countSigns(diff, sign), 0);
        box.innerHTML = [
          ...changed.map(([name, diff]) => fileHtml(name, diffHtml(diff))),
          fileHtml(`${fileOf(newest)}, new`, plainHtml(agentCode[library](newest))),
        ].join('');
        const removed = total('-') ? `, ${total('-')} removed` : '';
        const where = `${changed.length} ${changed.length === 1 ? 'file' : 'files'}`;
        caption.textContent = `${total('+')} added${removed} in ${where}, and one new file`;
      }
      box.scrollTop = 0;
    });

    const hears =
      newest.on === 'asked' ? `questions about ${newest.area}` : `what ${newest.from} sends`;
    $('.who').innerHTML = everything
      ? `The files that wire <b>${agents} agents</b> together`
      : `Agent ${agents}: <b>${newest.id}</b><span>hears ${hears}</span>`;
  };

  function show(wanted: number) {
    const size = clamp(Math.round(wanted), 3, 100);
    if (size === agents) return;
    agents = size;
    slider.value = String(agents);
    slider.style.setProperty('--p', `${((agents - 3) / 97) * 100}%`);
    $('.ctl b').textContent = String(agents);

    const shop = shopOf(agents);
    for (const list of [lines, dots]) {
      list.forEach((el, i) => {
        el.classList.toggle('on', i < shop.length);
        el.classList.toggle('new', i === shop.length - 1);
      });
    }
    dots.forEach((dot, i) => {
      dot.setAttribute('r', i === shop.length - 1 ? '11' : '7.5');
    });
    const topics = new Set(shop.map((agent) => agent.area));
    for (const label of areas) label.classList.toggle('on', topics.has(label.dataset.area ?? ''));

    $('.changes figcaption').innerHTML = [
      `<b>${sums.m4.get(agents)}</b><span>lines changed<br>with m4trix</span>`,
      `<b class="lg">${sums.lg.get(agents)}</b><span>lines changed<br>with LangGraph</span>`,
    ].join('');
    chart.keep(agents);
    cancelAnimationFrame(late);
    late = requestAnimationFrame(writeCode);
  }

  slider.addEventListener(
    'input',
    () => {
      stop();
      show(Number(slider.value));
    },
    { signal },
  );
  playButton.addEventListener(
    'click',
    () => {
      if (playing) {
        stop();
        return;
      }
      if (agents >= 100) show(3);
      playButton.textContent = 'Stop';
      playing = setInterval(() => {
        show(agents + 1);
        if (agents >= 100) stop();
      }, 150);
    },
    { signal },
  );
  show(50);
  kit.choose($$('.cdh .seg button'), (index) => {
    everything = index === 1;
    writeCode();
  });
}

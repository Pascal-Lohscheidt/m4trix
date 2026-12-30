import { animate } from 'animejs';
import { type Canvas, clamp, type Kit } from '@/lib/site/kit';
import { createTile } from '@/lib/site/tiles';

export function startKillTest(kit: Kit) {
  const text = kit.$('.giant');
  addTiles(text);
  startWords(kit, text);
  startDots(kit);
}

/** Tiles in the text, next to the words they stand for. */
function addTiles(text: HTMLElement) {
  const [, servers, killed, finished, twice] = text.querySelectorAll('b');
  const tiles = (...list: Parameters<typeof createTile>[]) => {
    const group = document.createElement('span');
    group.className = 'w';
    group.style.whiteSpace = 'nowrap';
    group.style.letterSpacing = '0';
    group.append(...list.map(([icon, look = 'on']) => createTile(icon, look)));
    return group;
  };
  servers?.prepend(tiles(['mark'], ['mark'], ['mark']), ' ');
  killed?.append(' ', tiles(['mark', 'x']));
  finished?.append(' ', tiles(['model'], ['refund'], ['answer']));
  twice?.append(' ', tiles(['refund']));
}

/** The text lights up word by word while the reader scrolls. */
function startWords({ still, signal }: Kit, text: HTMLElement) {
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = node.data.split(/(\s+)/).map((part) => {
      if (!part.trim()) return part;
      const word = document.createElement('span');
      word.className = 'w';
      word.textContent = part;
      return word;
    });
    node.replaceWith(...parts);
  }
  const words = text.querySelectorAll('.w');
  const light = () => {
    const box = text.getBoundingClientRect();
    const read = (innerHeight * 0.86 - box.top) / (box.height + innerHeight * 0.22);
    const lit = still ? words.length : Math.ceil(clamp(read) * words.length);
    words.forEach((word, i) => {
      word.classList.toggle('in', i < lit);
    });
  };
  light();
  addEventListener('scroll', light, { passive: true, signal });
}

/** Why a run took as long as it did. */
const COLORS = ['#38bdf8', '#ff5d73', '#ffffff'] as const;
const REASONS = ['one server', 'its server was killed', 'moved by the deploy'];

interface Dot {
  /** When it began and how long it took, in seconds. */
  began: number;
  took: number;
  /** 0: nothing happened, 1: its server was killed, 2: moved by a deploy */
  kind: 0 | 1 | 2;
}

/** The same test as 2,800 dots. */
function startDots(kit: Kit) {
  const el = kit.$<HTMLCanvasElement>('.dots canvas');
  const tip = kit.$('.tip');
  let runs: Dot[] = [];
  let shown = kit.still ? 1 : 0;
  let dots: { run: Dot; x: number; y: number }[] = [];
  const family = getComputedStyle(kit.root).fontFamily;

  const paint = ({ ctx, w, h }: Canvas) => {
    const small = w < 760;
    const left = small ? 20 : Math.max(24, (w - 1280) / 2);
    const X = (seconds: number) => left + (seconds / 62) * (w - left * 2);
    const Y = (seconds: number) => 34 + (1 - seconds / 34) * (h - 74);
    const write = (
      text: string,
      x: number,
      y: number,
      color: string,
      align: CanvasTextAlign = 'left',
    ) => {
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.fillText(text, x, y);
    };
    ctx.clearRect(0, 0, w, h);
    ctx.font = `500 ${small ? 14 : 16}px ${family}`;
    ctx.textBaseline = 'middle';
    dots = runs
      .filter((run) => run.began <= shown * 60)
      .map((run) => ({ run, x: X(run.began), y: Y(run.took) }));
    for (const kind of [0, 2, 1] as const) {
      const size = kind ? (small ? 7 : 12) : small ? 4 : 7;
      ctx.globalAlpha = kind ? 1 : 0.55;
      ctx.fillStyle = COLORS[kind];
      for (const { run, x, y } of dots) {
        if (run.kind !== kind) continue;
        ctx.beginPath();
        ctx.roundRect(x - size / 2, y - size / 2, size, size, size * 0.28);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    write('1.3 seconds', X(0), Y(1.3) - 20, '#a3a3a3');
    if (shown > 0.2) {
      const text = small ? '17 of its 18 runs' : '17 of the 18 runs on the killed server';
      write(text, X(10.4) + 18, Y(31.9), '#ff9aa8');
    }
    if (shown > 0.95) {
      const text = small ? 'deploy' : '20 runs, moved by a deploy';
      write(text, X(56.6), Y(2.8) - 24, '#fff', small ? 'right' : 'center');
    }
    write('start', X(0), h - 14, '#8a8a8a');
    write('60 s', X(60), h - 14, '#8a8a8a', 'right');
  };
  const canvas = kit.canvas(el, paint);

  // the numbers are 33 KB, so they come when the reader is close
  kit.near(
    el,
    async () => {
      const { default: rows } = await import('../kill-test.json');
      if (kit.signal.aborted) return;
      runs = rows.map(([began = 0, took = 0, moved]) => ({
        began: began / 10,
        took: took / 100,
        kind: moved ? (began < 200 ? 1 : 2) : 0,
      }));
      paint(canvas);
      if (kit.still) return;
      kit.seen(
        el,
        () => {
          const time = { shown: 0 };
          const animation = animate(time, {
            shown: 1,
            duration: 2600,
            ease: 'linear',
            onUpdate: () => {
              shown = time.shown;
              paint(canvas);
            },
          });
          kit.keep(animation);
        },
        0.4,
      );
    },
    '1200px',
  );
  document.fonts.ready.then(() => paint(canvas));

  const { signal } = kit;
  el.addEventListener(
    'pointermove',
    (event) => {
      const box = el.getBoundingClientRect();
      const mouse = { x: event.clientX - box.left, y: event.clientY - box.top };
      let best: (typeof dots)[number] | null = null;
      let distance = 600;
      for (const dot of dots) {
        const d = (dot.x - mouse.x) ** 2 + (dot.y - mouse.y) ** 2 - (dot.run.kind ? 80 : 0);
        if (d < distance) {
          distance = d;
          best = dot;
        }
      }
      tip.style.opacity = best ? '1' : '0';
      if (!best) return;
      tip.textContent = `${best.run.took.toFixed(2)} s, ${REASONS[best.run.kind]}`;
      const x = Math.min(canvas.w - tip.offsetWidth - 8, best.x + 12);
      tip.style.transform = `translate(${x}px, ${Math.max(0, best.y - 42)}px)`;
    },
    { signal },
  );
  el.addEventListener(
    'pointerleave',
    () => {
      tip.style.opacity = '0';
    },
    { signal },
  );
}

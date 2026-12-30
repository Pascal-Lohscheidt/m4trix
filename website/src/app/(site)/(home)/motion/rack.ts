import { animate } from 'animejs';
import { element, type Kit } from '@/lib/site/kit';
import { QUESTIONS, RUNS_PER_SERVER } from '../questions';

/** More runs than this do not fit on a server that takes over from another one. */
const MOST = 9;

interface Run {
  el: HTMLElement;
  /** 0 to 4: the step it works on. 5: done. */
  step: number;
  /** How long it has been done. */
  rested: number;
}

interface Server {
  el: HTMLElement;
  list: HTMLElement;
  label: HTMLElement;
  runs: Run[];
  state: 'on' | 'boot' | 'dead';
}

const paint = ({ el, step }: Run) => {
  el.querySelectorAll('u').forEach((square, i) => {
    square.className = i < step ? 'd' : i === step ? 'n' : '';
  });
  el.classList.toggle('ok', step > 4);
};

/** The first screen. A simulation: a click kills a server, and the others take its runs. */
export function startRack(kit: Kit) {
  const { still, wide, root, signal } = kit;
  const wanted = wide ? RUNS_PER_SERVER : RUNS_PER_SERVER - 1;
  let asked = 3 * RUNS_PER_SERVER;

  const servers = kit.$$('.server').map<Server>((el) => {
    const list = el.querySelector('ul') as HTMLElement;
    const items = [...list.children] as HTMLElement[];
    for (const extra of items.splice(wanted)) extra.remove();
    return {
      el,
      list,
      label: el.querySelector('em') as HTMLElement,
      runs: items.map((item) => ({ el: item, step: Number(item.dataset.step), rested: 0 })),
      state: 'on',
    };
  });

  const newRun = (server: Server) => {
    const el = element(
      'li',
      'run',
      `<span>${QUESTIONS[asked++ % QUESTIONS.length]}</span><i>${'<u></u>'.repeat(5)}</i>`,
    );
    const run: Run = { el, step: 0, rested: 0 };
    server.runs.push(run);
    server.list.append(el);
    paint(run);
    animate(el, { opacity: [0, 1], duration: 400 });
  };

  const write = ({ el, label, runs, state }: Server) => {
    label.textContent = { on: `${runs.length} runs`, boot: 'starts', dead: 'killed' }[state];
    el.classList.toggle('dead', state === 'dead');
    el.classList.toggle('boot', state === 'boot');
  };
  servers.forEach(write);

  /** Every run of a dead server goes to the server with the fewest runs. */
  const handOver = (dead: Server) => {
    const alive = servers.filter((server) => server.state === 'on');
    if (!alive.length) return;
    dead.runs.splice(0).forEach((run, i) => {
      const next = alive.reduce((a, b) => (b.runs.length < a.runs.length ? b : a));
      if (next.runs.length >= MOST) next.runs.shift()?.el.remove();
      const from = run.el.getBoundingClientRect();
      run.step = Math.min(run.step, 4);
      next.runs.push(run);
      next.list.append(run.el);
      paint(run);
      run.el.classList.add('new');
      kit.after(2600, () => run.el.classList.remove('new'));
      if (!still) fly(run.el, from, i);
    });
    servers.forEach(write);
  };

  /** A copy of the run flies over the page to its new place. */
  const fly = (el: HTMLElement, from: DOMRect, i: number) => {
    const to = el.getBoundingClientRect();
    const copy = el.cloneNode(true) as HTMLElement;
    copy.classList.add('fly');
    root.append(copy);
    el.style.visibility = 'hidden';
    const corner = (box: DOMRect) => ({
      x: box.left + box.width / 2 - copy.offsetWidth / 2,
      y: box.top + box.height / 2 - copy.offsetHeight / 2,
    });
    const a = corner(from);
    const b = corner(to);
    const scrolled = scrollY;
    copy.style.opacity = '0';
    animate(copy, {
      x: [a.x, b.x],
      y: [
        { from: a.y, to: Math.min(a.y, b.y) - 60 - i * 6, ease: 'outQuad' },
        { to: b.y, ease: 'inQuad' },
      ],
      rotate: [-6, 4],
      opacity: { from: 1, to: 1, duration: 1 },
      duration: 760,
      delay: i * 75,
      onUpdate: () => {
        copy.style.marginTop = `${scrolled - scrollY}px`;
      },
      onComplete: () => {
        copy.remove();
        el.style.visibility = '';
      },
    });
  };

  const kill = (server: Server) => {
    if (server.state !== 'on') return;
    server.state = 'dead';
    write(server);
    if (!still) {
      animate(server.el, {
        translate: ['0px 0px', '0px 26px'],
        duration: 600,
        ease: 'outBounce',
      });
    }
    kit.after(still ? 0 : 1300, () => handOver(server));
    kit.after(4600, () => {
      server.state = 'boot';
      write(server);
    });
    kit.after(6200, () => {
      server.state = 'on';
      write(server);
      if (!still) {
        animate(server.el, { translate: '0px 0px', duration: 700, ease: 'outExpo' });
      }
      // if all three were dead, their runs waited for this one
      for (const other of servers) if (other.state === 'dead') handOver(other);
    });
  };
  for (const server of servers) {
    server.el.addEventListener('click', () => kill(server), { signal });
    server.el.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        kill(server);
      },
      { signal },
    );
  }

  if (still) return;
  let since = 0;
  kit.loop(kit.$('.rack'), (_, step) => {
    since += step;
    if (since < 0.34) return;
    since = 0;
    for (const server of servers) if (server.state === 'on') work(server);
  });

  const work = (server: Server) => {
    for (const run of [...server.runs]) {
      if (run.step > 4) {
        if (++run.rested > 5) {
          server.runs.splice(server.runs.indexOf(run), 1);
          run.el.remove();
        }
      } else if (Math.random() < 0.3) {
        run.step++;
        paint(run);
      }
    }
    if (server.runs.length < wanted) newRun(server);
    write(server);
  };
}

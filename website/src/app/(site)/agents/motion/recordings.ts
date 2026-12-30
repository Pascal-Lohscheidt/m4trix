import { clamp, easeOut, element, type Kit } from '@/lib/site/kit';
import type { Cluster, Slab, Tone, Wire } from '@/lib/site/scene/cluster';
import { type Point, route } from '@/lib/site/scene/route';
import recordings from '../recordings.json';

type Scenario = keyof typeof recordings;

/** What really happened, in ms: recorded with two server processes, a chat client and a Postgres. */
interface Recording {
  /** Server, step, start, end. A negative end: the server died then. */
  runs: [server: string, step: number, start: number, end: number][];
  marks: [ms: number, who: string, what: string, extra?: unknown][];
  /** What the page showed. */
  shows: [ms: number, who: string, state: string, parts: string[]][];
  end: number;
}

const RECORDINGS = recordings as unknown as Record<Scenario, Recording>;

/** The line under the picture, from a time on. */
const CAPTIONS: Record<Scenario, [ms: number, text: string][]> = {
  crash: [
    [0, 'Server A runs the agent. Each finished step is stored.'],
    [2157, 'Server A pays the refund.'],
    [2508, 'kill -9. Server B hears nothing from A and waits for 30 seconds.'],
    [
      33820,
      'Server B reads three steps and runs the refund again. The key is known, so nobody pays twice.',
    ],
    [34533, 'The run continues.'],
    [35235, 'Done. One answer, one refund.'],
  ],
  deploy: [
    [0, 'Server A runs the agent. Each finished step is stored.'],
    [1800, 'Server A is told to stop. It hands the run over.'],
    [2049, 'Server B asks the model again. The first two steps come from the store.'],
    [2760, 'The run continues.'],
    [4169, 'Done. The page stayed open and kept its chat.'],
  ],
  reload: [
    [0, 'Server A runs the agent, and the page follows.'],
    [1902, 'The page is closed. The run continues.'],
    [2803, 'A new page loads what is stored and follows the rest.'],
    [3665, 'Done. No step ran twice.'],
  ],
  approve: [
    [0, 'Server A runs the agent.'],
    [2167, 'The refund needs a yes. The run is over, and the question is stored.'],
    [2685, 'kill -9 on both servers.'],
    [3877, 'A new server is up. The new page still shows the question.'],
    [4579, 'The answer is yes. It starts a run on server C.'],
    [6039, 'Done. One refund, on a server that never saw the question.'],
  ],
  twice: [
    [0, 'The first call starts a run on server A.'],
    [219, 'The second call reaches server B. It has the same key, so nothing starts.'],
    [2143, 'Server A continues alone.'],
    [3552, 'Done. Two calls, one run, one refund.'],
  ],
};

const STATES: Record<string, string> = {
  running: 'runs',
  done: 'done',
  'awaiting-approval': 'may it run?',
};

type Clock = { toMs(seconds: number): number; toSeconds(ms: number): number };

/** Seconds on the screen and ms of the recording. Only a silence of more than 5 s is played faster. */
function clockOf({ marks, runs }: Recording): Clock {
  const killed = marks.find((mark) => mark[2] === 'kill -9')?.[0] ?? 0;
  const back = runs.find((run) => run[2] > killed)?.[2] ?? 0;
  if (!killed || back - killed <= 5000) {
    return { toMs: (seconds) => seconds * 1000, toSeconds: (ms) => ms / 1000 };
  }
  const silence = 3.4;
  const start = killed / 1000;
  return {
    toMs(seconds) {
      if (seconds < start) return seconds * 1000;
      if (seconds >= start + silence) return back + (seconds - start - silence) * 1000;
      return killed + clamp((seconds - start - 0.6) / (silence - 0.6)) ** 1.5 * (back - killed);
    },
    toSeconds(ms) {
      if (ms <= killed) return ms / 1000;
      if (ms >= back) return start + silence + (ms - back) / 1000;
      return start + ((ms - killed) / (back - killed)) * silence;
    },
  };
}

const write = (el: Element | null, text: string) => {
  if (el && el.textContent !== text) el.textContent = text;
};

interface Block extends Slab {
  el: HTMLElement;
}

/** We broke one refund five ways: plays the recordings as a 3D picture, with HTML on top of it. */
export function startRecordings(kit: Kit) {
  const { $, $$, still } = kit;
  const stage = $('.stage');
  const deck = $('.deck');
  const slot = $('.slot');
  const cases = $$('.cases li');
  const wide = innerWidth > 1000;

  const add = (kind: string, tone: Tone, top: number, html: string): Block => {
    const el = element('div', `srv ${kind}`, html);
    deck.append(el);
    const place = { x: 0, y: 0, w: 0, h: 0, lift: 0 };
    return { el, tone, top, ...place, gone: 0, fall: false, glow: 0, lit: 0 };
  };
  const steps = ['model', kit.wide ? 'find_order' : 'find', 'model', 'refund', 'answer'];
  const page = add('pg', 'mine', 0, '<span>Page</span><small></small>');
  const one = add('sv', 'mine', 0, '<span>Server A</span>');
  const two = add('sv', 'mine', 0, '<span>Server B</span>');
  const store = add('sto', 'data', 0, '<span>Store</span>');
  const [onOne, onTwo, stored] = [0, 1, 2].map(() =>
    steps.map((name) => add('st', 'sky', 24, name)),
  ) as [Block[], Block[], Block[]];
  const blocks = [page, one, two, store, ...onOne, ...onTwo, ...stored];

  const wire = (): Wire => ({ points: [], on: true, at: null });
  const wires = { pageOne: wire(), pageTwo: wire(), oneStore: wire(), twoStore: wire() };
  const picture = { slabs: blocks, wires: Object.values(wires) };

  /** Puts the HTML where the blocks are. */
  const label = () => {
    for (const { el, tone, x, y, w, h, gone, top, lift } of blocks) {
      el.dataset.t = tone;
      el.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;opacity:${Math.max(0, 1 - gone * 5)};transform:translateZ(${top + lift}px)`;
    }
  };
  const layOut = () => {
    const box = stage.getBoundingClientRect();
    const { left, top, width, height } = slot.getBoundingClientRect();
    // all places are parts of the slot
    const X = (part: number) => left - box.left + part * width;
    const Y = (part: number) => top - box.top + part * height;
    const put = (block: Block, x: number, y: number, w: number, h: number) =>
      Object.assign(block, { x: X(x + w / 2), y: Y(y + h / 2), w: w * width, h: h * height });
    put(page, 0, 0, 0.27, 0.68);
    put(one, 0.34, 0, 0.66, 0.31);
    put(two, 0.34, 0.37, 0.66, 0.31);
    put(store, 0, 0.77, 1, 0.23);
    steps.forEach((_, i) => {
      const x = 0.352 + i * 0.128;
      put(onOne[i] as Block, x, 0.13, 0.12, 0.145);
      put(onTwo[i] as Block, x, 0.5, 0.12, 0.145);
      put(stored[i] as Block, x, 0.8, 0.12, 0.17);
    });
    const way = (...corners: Point[]) => route(...corners.map(([x, y]): Point => [X(x), Y(y)]));
    wires.pageOne.points = way([0.27, 0.16], [0.34, 0.16]);
    wires.pageTwo.points = way([0.27, 0.53], [0.34, 0.53]);
    wires.oneStore.points = way([0.985, 0.31], [0.985, 0.37]);
    wires.twoStore.points = way([0.68, 0.68], [0.68, 0.77]);
    label();
  };

  let scenario: Scenario = 'crash';
  let clock = clockOf(RECORDINGS.crash);
  let cluster: Cluster | null = null;
  const time = $('.clock b');
  const caption = $('.state');

  /** The picture at `ms` of the recording. `seconds` is the time on the screen, for what only moves. */
  const show = (ms: number, seconds: number) => {
    const { runs, marks, shows, end } = RECORDINGS[scenario];
    const when = (what: string, who?: string) =>
      marks.find((mark) => mark[2] === what && (!who || mark[1] === who))?.[0] ?? Infinity;
    /** Seconds on the screen since `at`, or -1 before it. */
    const since = (at: number) => (at === Infinity || ms < at ? -1 : seconds - clock.toSeconds(at));
    const approval = scenario === 'approve';
    const webhook = scenario === 'twice';
    const started = when('started');
    const other = approval && ms >= started ? 'C' : 'B';

    // the servers
    for (const [server, name] of [
      [one, 'A'],
      [two, 'B'],
    ] as const) {
      const killed = when('kill -9', name);
      const ended = since(Math.min(killed, when('app.stop()', name)));
      server.fall = killed !== Infinity;
      server.gone = ended < 0 ? 0 : clamp(ended / 1.2);
    }
    if (other === 'C') {
      two.fall = false;
      two.gone = 1 - easeOut(clamp(since(started) / 0.7));
    }
    write(two.el.firstElementChild, `Server ${other}`);

    // the steps on them
    for (const [row, server, name] of [
      [onOne, one, 'A'],
      [onTwo, two, other],
    ] as const) {
      row.forEach((block, i) => {
        const run = runs.findLast((r) => r[0] === name && r[1] === i && ms >= r[2]);
        block.fall = server.fall;
        if (!run) {
          block.gone = 1;
          return;
        }
        const [, , start, stop] = run;
        const busy = ms < Math.abs(stop);
        const again = runs.some((r) => r[1] === i && r[2] < start);
        const cut = !busy && stop < 0;
        const appeared = easeOut(clamp((seconds - clock.toSeconds(start)) / 0.25));
        block.gone = Math.max(server.gone, 1 - appeared);
        block.tone = cut ? 'red' : 'sky';
        block.lift = busy ? 10 : 0;
        block.lit = busy ? (again ? 1.3 : 0.85) : 0;
        block.glow = busy ? 0 : cut ? 0.3 : 0.1;
      });
    }

    // the steps in the store
    let saving: { server: string; for: number } | null = null;
    stored.forEach((block, i) => {
      const run = runs.find((r) => r[1] === i && r[3] > 0);
      const age = run ? since(run[3]) : -1;
      block.gone = age < 0 ? 1 : 1 - easeOut(clamp(age / 0.4));
      block.glow = 0.1;
      if (run && age >= 0 && age < 0.8) saving = { server: run[0], for: age };
    });

    // the page
    const closed =
      (ms >= when('closed') && ms < when('opened')) ||
      (approval && ms >= when('kill -9') && ms < started);
    page.gone += ((closed ? 1 : 0) - page.gone) * (cluster && !still ? 0.16 : 1);
    if (page.gone < 0.004) page.gone = 0;
    write(page.el.firstElementChild, webhook ? 'Webhook' : 'Page');
    write(
      page.el.lastElementChild,
      webhook
        ? 'No page here.\nA webhook calls.'
        : pageText(shows.findLast((entry) => entry[0] <= ms)),
    );

    // lights: the page talks to the server that has the run, finished steps go to the store and back
    const moved = since((runs.find((r) => r[0] === other)?.[2] ?? Infinity) - 1);
    const beat = (seconds * 0.9) % 1.9;
    const talking = ms < end && beat < 1.3 ? beat : null;
    const call = (at: number) => (since(at) >= 0 && since(at) < 0.8 ? since(at) / 0.6 : null);
    const paged = page.gone <= 0.5;
    wires.pageOne.on = one.gone <= 0.1 && paged;
    wires.pageTwo.on = two.gone <= 0.1 && paged;
    wires.oneStore.on = one.gone <= 0.1;
    wires.pageOne.at = webhook ? call(14) : talking;
    wires.pageTwo.at = moved >= 0 ? talking : webhook ? call(219) : null;
    const save = saving as { server: string; for: number } | null;
    wires.oneStore.at = save?.server === 'A' ? save.for / 0.35 : null;
    const loading = moved >= 0 && moved < 0.7 ? 1 - moved / 0.5 : null;
    wires.twoStore.at = save ? save.for / 0.5 : loading;

    write(caption, CAPTIONS[scenario].findLast((line) => ms >= line[0])?.[1] ?? '');
    write(time, (Math.min(ms, end) / 1000).toFixed(2));
  };

  /** Without motion: the end of the recording. */
  const showEnd = () => {
    show(RECORDINGS[scenario].end + 1, 1000);
    label();
    cluster?.frame(picture, 0, 1);
  };
  /** When this recording began, in seconds of the loop. Null: with the next frame. */
  let began: number | null = null;
  const play = () => {
    began = null;
    page.gone = 0;
    if (still || !cluster) showEnd();
  };

  layOut();
  kit.choose($$('.incidents button'), (index) => {
    const chosen = cases[index]?.dataset.scenario as Scenario;
    cases.forEach((item, i) => {
      item.hidden = i !== index;
      item.classList.toggle('now', i === index);
    });
    scenario = chosen;
    clock = clockOf(RECORDINGS[chosen]);
    play();
  });
  const again = $('.again');
  again.hidden = still;
  again.addEventListener('click', play, { signal: kit.signal });
  kit.sized(stage, () => {
    layOut();
    cluster?.resize();
    if (still || !cluster) showEnd();
  });
  if (still) return;

  kit.near(stage, async () => {
    const { createCluster } = await import('@/lib/site/scene/cluster');
    if (kit.signal.aborted) return;
    const scene = createCluster($<HTMLCanvasElement>('.stage .gl'), deck, {
      tint: '#38bdf8',
      cell: wide ? 24 : 17,
    });
    if (!scene) return;
    kit.clean(scene.dispose);
    cluster = scene;
    stage.classList.add('live');
    Object.assign(scene.view, wide ? { rx: -0.44, ry: 0.13, z: -10 } : { rx: -0.2, ry: 0.06 });
    stage.addEventListener(
      'pointermove',
      (event) => {
        if (event.pointerType !== 'mouse') return;
        const box = stage.getBoundingClientRect();
        scene.view.mouseX = ((event.clientX - box.left) / box.width) * 2 - 1;
        scene.view.mouseY = ((event.clientY - box.top) / box.height) * 2 - 1;
      },
      { signal: kit.signal },
    );

    // the first recording waits until the picture can be seen
    let watched = false;
    kit.seen(
      slot,
      () => {
        watched = true;
        began = null;
      },
      0.6,
    );
    kit.loop(stage, (now, step) => {
      began ??= now + 0.5;
      const seconds = watched ? Math.max(0, now - began) : 0;
      show(clock.toMs(seconds), seconds);
      label();
      scene.frame(picture, now, step);
    });
  });
}

/** What the chat client showed at that time. */
function pageText(entry: Recording['shows'][number] | undefined): string {
  if (!entry) return 'waits for you';
  const lines = entry[3].map((part) => {
    if (part.startsWith('text: ')) return 'Order 1042 is refunded.';
    return part.replace(/^(\w+): (.+)$/, (_, tool, state) => `${tool}: ${STATES[state] ?? state}`);
  });
  return lines.join('\n') || 'the agent thinks';
}

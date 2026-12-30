import { animate, stagger } from 'animejs';
import type { Body, Engine } from 'matter-js';
import { ICONS, type IconName, svgAttributes } from './icons';
import { clamp, type Kit, lerp } from './kit';

/** `on` in the accent colour, `n` its dark version, `x` red: this step was cut off. */
export type TileLook = '' | 'on' | 'n' | 'x';

const SVG = 'http://www.w3.org/2000/svg';

/** The same tile as `<Tile />` in components/site/Icon.tsx, made in the browser. */
export function createTile(icon: IconName, look = ''): HTMLElement {
  const drawing = ICONS[icon];
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of Object.entries(svgAttributes(drawing))) svg.setAttribute(name, value);
  for (const [tag, attributes] of drawing.shapes) {
    const shape = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  const tile = document.createElement('span');
  tile.className = `tile ${look}`.trim();
  tile.setAttribute('aria-hidden', 'true');
  tile.append(svg);
  return tile;
}

/** A tile that travels from dock to dock while the reader scrolls. */
export interface Traveller {
  el: HTMLElement;
  docks: HTMLElement[];
  /** How far it is on the way from dock to dock, 0 to 1. One leg less than docks. */
  legs: (() => number)[];
  /** Full turns on each leg. */
  spin: number[];
  /** Where it is now: 1.5 is halfway between the second and the third dock. */
  place: number;
}

const soft = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (2 - 2 * p) ** 2 / 2);

/** Moves tiles between their docks. A tile at rest is a child of its dock, so it cannot shake there. */
export function travel({ root, still, frame, clean }: Kit, tiles: Traveller[]) {
  const sky = document.createElement('div');
  sky.className = 'sky';
  root.append(sky);
  clean(() => sky.remove());

  const home = new Map<Traveller, number>();
  const rest = (tile: Traveller, dock: number) => {
    if (home.get(tile) === dock) return;
    home.set(tile, dock);
    tile.el.style.transform = '';
    tile.docks[dock]?.append(tile.el);
  };
  for (const tile of tiles) rest(tile, still ? tile.docks.length - 1 : 0);
  if (still) return;

  const measure = (dock: HTMLElement) => {
    const box = dock.getBoundingClientRect();
    return {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      size: dock.offsetWidth,
      turn: Number(dock.dataset.r ?? 0),
    };
  };

  frame(() => {
    const flying: { tile: Traveller; leg: number; p: number; transform: string }[] = [];
    for (const tile of tiles) {
      let goal = 0;
      for (const leg of tile.legs) {
        const p = clamp(leg());
        goal += p;
        if (p < 1) break;
      }
      const far = Math.abs(goal - tile.place) > 1.4;
      tile.place = far ? goal : lerp(tile.place, goal, 0.2);
      if (Math.abs(goal - tile.place) < 0.004) tile.place = goal;

      const leg = Math.floor(tile.place);
      const p = tile.place - leg;
      const from = tile.docks[leg];
      const to = tile.docks[leg + 1];
      if (p === 0 || !from || !to) {
        rest(tile, leg);
        continue;
      }
      const a = measure(from);
      const b = measure(to);
      const x = lerp(a.x, b.x, soft(p));
      const y = lerp(a.y, b.y, lerp(p * p, p, 0.35));
      const turn = lerp(a.turn, b.turn, p) + (tile.spin[leg] ?? 0) * 360 * soft(p);
      const scale = lerp(a.size, b.size, soft(p)) / 120;
      const transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) rotate(${turn.toFixed(2)}deg) scale(${scale.toFixed(4)})`;
      flying.push({ tile, leg, p, transform });
    }
    // all measured, now write
    for (const { tile, transform } of flying) {
      if (home.get(tile) !== -1) {
        home.set(tile, -1);
        sky.append(tile.el);
      }
      tile.el.style.transform = transform;
    }
  });
}

/** 0 to 1 while the middle of `el` moves up from `from` to `to` (parts of the window's height). */
export const rising = (el: Element, from: number, to: number) => () => {
  const box = el.getBoundingClientRect();
  const y = (box.top + box.height / 2) / innerHeight;
  return Math.min((from - y) / (from - to), scrollY / 160);
};

/** Things that fall in from above, one after the other, when `el` comes into view. */
export function dropIn(
  { still, seen }: Kit,
  el: Element,
  items: HTMLElement[],
  { gap = 45, high = 300, delay = 0 } = {},
) {
  if (still) return;
  for (const item of items) item.style.opacity = '0';
  seen(
    el,
    () => {
      animate(items, {
        translate: [`0px ${-high}px`, '0px 0px'],
        opacity: { to: 1, duration: 120 },
        duration: 760,
        ease: 'outBounce',
        delay: stagger(gap, { start: delay }),
      });
    },
    0.3,
  );
}

type Physics = typeof import('matter-js');

/** A floor and two walls around `box`. They follow its size. */
function room(
  { Bodies, Composite }: Physics,
  engine: Engine,
  box: HTMLElement,
  /** How far the middle of the walls is outside of the box. */
  { left, right }: { left: number; right: number },
) {
  let walls: Body[] = [];
  let width = 0;
  let height = 0;
  return {
    /** True when the size has changed. */
    fit() {
      if (box.clientWidth === width && box.clientHeight === height) return false;
      width = box.clientWidth;
      height = box.clientHeight;
      const fixed = { isStatic: true, friction: 0.9 };
      const side = { y: height / 2 - 800, width: 120, height: height + 3000 };
      for (const wall of walls) Composite.remove(engine.world, wall);
      walls = [
        Bodies.rectangle(width / 2, height + 60, width * 3, 120, fixed),
        Bodies.rectangle(-left, side.y, side.width, side.height, fixed),
        Bodies.rectangle(width + right, side.y, side.width, side.height, fixed),
      ];
      Composite.add(engine.world, walls);
      return true;
    },
    get width() {
      return width;
    },
  };
}

const frameTime = (step: number) => Math.min(1000 / 60, Math.max(8, step * 1000));

/** icon, look, size on a wide screen */
export type PileTile = [icon: IconName, look: TileLook, size: number];

/** The pile of tiles at the end of a page. They fall when you get there, and you can throw them. */
export function pile(kit: Kit, list: PileTile[]) {
  const box = kit.$('.pile');
  const tiles = list.slice(0, kit.wide ? 14 : 9).map(([icon, look, size]) => {
    const tile = createTile(icon, look);
    tile.style.setProperty('--s', `${kit.wide ? size : size * 0.62}px`);
    return tile;
  });
  if (kit.still) {
    box.classList.add('flat');
    box.append(...tiles);
    return;
  }
  kit.near(box, async () => {
    const physics = (await import('matter-js')).default;
    if (!kit.signal.aborted) throwable(kit, physics, box, tiles);
  });
}

function throwable(kit: Kit, physics: Physics, box: HTMLElement, tiles: HTMLElement[]) {
  const { Engine, Bodies, Body, Composite, Sleeping } = physics;
  const engine = Engine.create({ gravity: { x: 0, y: 1.5, scale: 0.001 }, enableSleeping: true });
  const walls = room(physics, engine, box, { left: 46, right: 46 });
  walls.fit();

  box.append(...tiles);
  const items = tiles.map((el, i) => {
    const size = el.offsetWidth;
    const x = walls.width * (0.42 + 0.52 * ((i * 0.618) % 1));
    const body = Bodies.rectangle(x, -90 - i * 115, size, size * 1.07, {
      chamfer: { radius: size * 0.22 },
      restitution: 0.28,
      friction: 0.5,
      density: 0.002,
      angle: (i % 5) - 2,
    });
    return { el, body, size };
  });
  const wake = () => {
    for (const { body } of items) Sleeping.set(body, false);
  };
  const draw = () => {
    for (const { el, body, size } of items) {
      const x = (body.position.x - size / 2).toFixed(1);
      const y = (body.position.y - size / 2).toFixed(1);
      el.style.transform = `translate(${x}px, ${y}px) rotate(${body.angle.toFixed(3)}rad)`;
    }
  };
  draw();

  kit.sized(box, () => {
    if (!walls.fit()) return;
    for (const { body } of items) {
      Body.setPosition(body, {
        x: clamp(body.position.x, 60, walls.width - 60),
        y: body.position.y,
      });
    }
    wake();
  });

  let falling = false;
  kit.seen(
    box,
    () => {
      falling = true;
      Composite.add(
        engine.world,
        items.map(({ body }) => body),
      );
    },
    0.25,
  );

  let held: Body | null = null;
  let hand = { x: 0, y: 0 };
  const { signal } = kit;
  const follow = (event: PointerEvent) => {
    const { left, top } = box.getBoundingClientRect();
    hand = { x: event.clientX - left, y: event.clientY - top };
  };
  const letGo = () => {
    if (held) Sleeping.set(held, false);
    held = null;
  };
  box.addEventListener(
    'pointerdown',
    (event) => {
      const el = (event.target as Element).closest('.tile');
      const item = items.find((candidate) => candidate.el === el);
      if (!item || !falling) return;
      event.preventDefault();
      held = item.body;
      item.el.setPointerCapture(event.pointerId);
      follow(event);
      Sleeping.set(held, false);
    },
    { signal },
  );
  box.addEventListener('pointermove', (event) => held && follow(event), { signal });
  box.addEventListener('pointerup', letGo, { signal });
  box.addEventListener('pointercancel', letGo, { signal });

  kit.loop(box, (_, step) => {
    if (!falling) return;
    if (held) {
      wake();
      Body.setVelocity(held, {
        x: (hand.x - held.position.x) * 0.28,
        y: (hand.y - held.position.y) * 0.28,
      });
    }
    Engine.update(engine, frameTime(step));
    draw();
  });
}

/** Something that falls: the middle and the size of `el` in px of the box, scaled from s0 to s1. */
export interface Falling {
  el: HTMLElement;
  x: number;
  y: number;
  w: number;
  h: number;
  s0?: number;
  s1?: number;
}

export interface Push {
  vx?: number;
  vy?: number;
  /** Turning speed. */
  va?: number;
  /** Angle at the start. */
  a?: number;
}

export interface Heap {
  add(thing: Falling, push?: Push): void;
  clear(): void;
}

/**
 * Things that fall to the floor of `box` and stay there, at most `max` of them and none left of
 * `left`. What falls before the physics are loaded waits for them. Null without motion.
 */
export function createHeap(kit: Kit, box: HTMLElement, { max = 99, left = 0 } = {}): Heap | null {
  if (kit.still) return null;
  let ready: Heap | null = null;
  const waiting: Parameters<Heap['add']>[] = [];
  import('matter-js').then(({ default: physics }) => {
    if (kit.signal.aborted) return;
    ready = heapOf(kit, physics, box, max, left);
    for (const args of waiting) ready.add(...args);
  });
  return {
    add: (...args) => {
      if (ready) ready.add(...args);
      else waiting.push(args);
    },
    clear: () => ready?.clear(),
  };
}

function heapOf(kit: Kit, physics: Physics, box: HTMLElement, max: number, left: number): Heap {
  const { Engine, Bodies, Body, Composite, Sleeping } = physics;
  const engine = Engine.create({ gravity: { x: 0, y: 1.7, scale: 0.001 }, enableSleeping: true });
  const items: (Required<Falling> & { body: Body; grown: number })[] = [];
  const walls = room(physics, engine, box, { left: 60 - left, right: 60 });
  kit.sized(box, () => {
    if (walls.fit()) for (const { body } of items) Sleeping.set(body, false);
  });

  const draw = ({ el, body, w, h, s0, s1, grown }: (typeof items)[number]) => {
    const x = (body.position.x - w / 2).toFixed(1);
    const y = (body.position.y - h / 2).toFixed(1);
    const scale = lerp(s0, s1, grown).toFixed(3);
    el.style.transform = `translate(${x}px, ${y}px) rotate(${body.angle.toFixed(3)}rad) scale(${scale})`;
  };
  const fade = ({ el, body }: (typeof items)[number]) => {
    Composite.remove(engine.world, body);
    animate(el, { opacity: 0, duration: 450, ease: 'outQuad', onComplete: () => el.remove() });
  };

  kit.loop(box, (_, step) => {
    if (!items.length) return;
    Engine.update(engine, frameTime(step));
    for (const item of items) {
      item.grown = Math.min(1, item.grown + step * 2.4);
      draw(item);
    }
  });

  return {
    add({ el, x, y, w, h, s0 = 1, s1 = 1 }, { vx = 0, vy = 0, va = 0, a = 0 } = {}) {
      const body = Bodies.rectangle(x, y, w * s1, h * s1, {
        chamfer: { radius: Math.min(w, h) * s1 * 0.2 },
        restitution: 0.25,
        friction: 0.6,
        density: 0.002,
        angle: a,
      });
      Body.setVelocity(body, { x: vx, y: vy });
      Body.setAngularVelocity(body, va);
      Composite.add(engine.world, body);
      const item = { el, x, y, w, h, s0, s1, body, grown: 0 };
      Object.assign(el.style, { left: '0', top: '0', margin: '0' });
      box.prepend(el);
      items.push(item);
      draw(item);
      while (items.length > max) {
        const oldest = items.shift();
        if (oldest) fade(oldest);
      }
    },
    clear() {
      items.splice(0).forEach(fade);
    },
  };
}

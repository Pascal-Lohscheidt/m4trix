import { animate, createTimer, type JSAnimation, stagger } from 'animejs';

/**
 * What the motion of a page is built from. The pages are plain HTML from the server; a page's
 * `motion.ts` gets a kit for its `<main>` and brings it to life. Everything a kit starts (listeners,
 * observers, timers, frames) stops with `dispose()`, when the reader goes to another page.
 */
export interface Kit {
  root: HTMLElement;
  /** The reader asked for less motion: show the end of each story at once. */
  still: boolean;
  /** Wider than a phone. */
  wide: boolean;
  /** Ends when the page goes away. Pass it to `addEventListener`. */
  signal: AbortSignal;
  $: <T extends Element = HTMLElement>(selector: string) => T;
  $$: <T extends Element = HTMLElement>(selector: string) => T[];
  /** Runs `fn` when the page goes away. */
  clean(fn: () => void): void;
  after(ms: number, fn: () => void): void;
  /** Keeps an animation that would outlive the page. */
  keep(animation: JSAnimation): JSAnimation;
  /** Runs `fn` in every frame. */
  frame(fn: () => void): void;
  /** Runs `fn(seconds since the start, seconds since the last frame)` while `el` is on the screen. */
  loop(el: Element, fn: (seconds: number, step: number) => void): void;
  /** Runs `fn(0)`, `fn(1)`, … every `ms` while `el` is on the screen. Without motion: `fn(-1)`, once. */
  every(el: Element, ms: number, fn: (step: number) => void): void;
  /** Runs `fn` once, when so much of `el` (0 to 1) is on the screen. */
  seen(el: Element, fn: () => void, part?: number): void;
  /** Runs `fn` when `el` is this close to the screen. */
  near(el: Element, fn: () => void, distance?: string): void;
  /** Runs `fn` now and whenever the size of `el` changes. */
  sized(el: Element, fn: () => void): void;
  /** A canvas that follows the size of its box. */
  canvas(el: HTMLCanvasElement, onSize: (canvas: Canvas) => void): Canvas;
  /** Buttons of which one is chosen. Returns the function that chooses. */
  choose(buttons: HTMLElement[], fn: (index: number) => void, first?: number): Choose;
  /** Counts the number in `el` to `to`. */
  count(el: HTMLElement, to: number, format?: (value: number) => string): void;
  dispose(): void;
}

/** Height of the navigation on a wide screen (`--nav` in site.css). */
export const NAV_HEIGHT = 64;

export type Choose = (index: number) => void;

export interface Canvas {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
}

export const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));
export const easeOut = (t: number) => 1 - (1 - t) ** 3;
export const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

/** The one element that has to be there. */
export function find<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`No ${selector} on this page`);
  return el;
}

/** `element('p', 'lead', 'text <b>as HTML</b>')`. Only for HTML that is written in this code. */
export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  html = '',
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (html) el.innerHTML = html;
  return el;
}

export function createKit(root: HTMLElement): Kit {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wide = matchMedia('(min-width: 761px)').matches;
  const abort = new AbortController();
  const cleaners: (() => void)[] = [];
  const clean = (fn: () => void) => {
    cleaners.push(fn);
  };
  const watch = (
    el: Element,
    options: IntersectionObserverInit,
    fn: (entry: IntersectionObserverEntry, observer: IntersectionObserver) => void,
  ) => {
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) fn(last, observer);
    }, options);
    observer.observe(el);
    clean(() => observer.disconnect());
  };

  const kit: Kit = {
    root,
    still,
    wide,
    signal: abort.signal,
    $: (selector) => find(root, selector),
    $$: <T extends Element>(selector: string) => [...root.querySelectorAll<T>(selector)],
    clean,
    after(ms, fn) {
      const id = setTimeout(fn, ms);
      clean(() => clearTimeout(id));
    },
    keep(animation) {
      clean(() => animation.pause());
      return animation;
    },
    frame(fn) {
      const timer = createTimer({ onUpdate: fn });
      clean(() => timer.pause());
    },
    loop(el, fn) {
      let id = 0;
      let start = 0;
      let last = 0;
      let visible = false;
      const tick = (now: number) => {
        if (!start) start = last = now;
        fn((now - start) / 1000, Math.min(0.05, (now - last) / 1000));
        last = now;
        id = visible ? requestAnimationFrame(tick) : 0;
      };
      watch(el, { rootMargin: '80px' }, (entry) => {
        visible = entry.isIntersecting;
        if (!visible || id) return;
        last = performance.now();
        if (!start) start = last;
        id = requestAnimationFrame(tick);
      });
      clean(() => {
        visible = false;
        cancelAnimationFrame(id);
      });
    },
    every(el, ms, fn) {
      if (still) {
        fn(-1);
        return;
      }
      let id: ReturnType<typeof setInterval> | undefined;
      let step = 0;
      watch(el, { threshold: 0.4 }, (entry) => {
        clearInterval(id);
        if (!entry.isIntersecting) return;
        fn(step++);
        id = setInterval(() => fn(step++), ms);
      });
      clean(() => clearInterval(id));
    },
    seen(el, fn, part = 0.35) {
      watch(el, { threshold: part }, (entry, observer) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        fn();
      });
    },
    near(el, fn, distance = '400px') {
      watch(el, { rootMargin: distance }, (entry, observer) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        fn();
      });
    },
    sized(el, fn) {
      fn();
      const observer = new ResizeObserver(fn);
      observer.observe(el);
      clean(() => observer.disconnect());
    },
    canvas(el, onSize) {
      const ctx = el.getContext('2d');
      if (!ctx) throw new Error('No 2D canvas');
      const canvas: Canvas = { ctx, w: 0, h: 0 };
      kit.sized(el, () => {
        const { width, height } = el.getBoundingClientRect();
        if (!width) return;
        const ratio = Math.min(2, devicePixelRatio || 1);
        canvas.w = width;
        canvas.h = height;
        el.width = Math.round(width * ratio);
        el.height = Math.round(height * ratio);
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        onSize(canvas);
      });
      return canvas;
    },
    choose(buttons, fn, first = 0) {
      const set = (index: number) => {
        buttons.forEach((button, i) => {
          button.classList.toggle('now', i === index);
          button.setAttribute('aria-pressed', String(i === index));
        });
        fn(index);
      };
      buttons.forEach((button, i) => {
        button.addEventListener('click', () => set(i), { signal: abort.signal });
      });
      set(first);
      return set;
    },
    count(el, to, format = (value) => String(Math.round(value))) {
      const from = Number(el.dataset.v ?? 0);
      el.dataset.v = String(to);
      if (still || from === to) {
        el.textContent = format(to);
        return;
      }
      const start = performance.now();
      const step = (now: number) => {
        if (abort.signal.aborted || el.dataset.v !== String(to)) return;
        const done = Math.min(1, (now - start) / 600);
        el.textContent = format(lerp(from, to, easeOut(done)));
        if (done < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
    dispose() {
      abort.abort();
      for (const fn of cleaners.splice(0)) fn();
    },
  };
  return kit;
}

/** Sections arrive part by part, in reading order: the lines of the heading, then `.rise`. */
export function arrive({ root, still, clean }: Kit) {
  if (still) return;
  const see = (el: Element, fn: () => void) => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || (!entry.isIntersecting && entry.boundingClientRect.top >= 0)) return;
        observer.disconnect();
        fn();
      },
      { rootMargin: '0px 0px -12% 0px' },
    );
    observer.observe(el);
    clean(() => observer.disconnect());
  };

  for (const section of root.querySelectorAll('.sec')) {
    if (section.getBoundingClientRect().top < innerHeight * 0.9) continue;
    const heading = section.querySelector('h2');
    const parts = [...section.querySelectorAll<HTMLElement>('.rise')].filter(
      (el) => el !== heading,
    );
    if (heading) {
      const lines = splitLines(heading);
      see(heading, () => {
        animate(lines, {
          y: ['112%', '0%'],
          duration: 1100,
          ease: 'outExpo',
          delay: stagger(95),
          onComplete: () => {
            for (const line of lines) line.style.transform = '';
          },
        });
      });
    }
    parts.forEach((part, i) => {
      part.style.opacity = '0';
      see(part, () => {
        animate(part, {
          opacity: [0, 1],
          y: [28, 0],
          duration: 900,
          ease: 'outExpo',
          delay: 120 + (i % 3) * 80,
          onComplete: () => {
            part.style.transform = '';
          },
        });
      });
    });
  }
}

/** Puts each line of a heading (split at `<br>`) into a box of its own, moved down. */
function splitLines(heading: HTMLElement): HTMLElement[] {
  const lines = heading.innerHTML.split(/<br\s*\/?>/);
  heading.innerHTML = lines.map((line) => `<span class="ln"><span>${line}</span></span>`).join(' ');
  const boxes = [...heading.querySelectorAll<HTMLElement>('.ln > span')];
  for (const box of boxes) box.style.transform = 'translateY(112%)';
  return boxes;
}

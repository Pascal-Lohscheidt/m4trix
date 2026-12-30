import { animate, type JSAnimation } from 'animejs';
import type { Kit } from '@/lib/site/kit';

/** Size of the picture of the viewer. All places are in its pixels. */
const WIDTH = 1440;
const HEIGHT = 860;

/** For each button: the middle of the view, and how close. */
const VIEWS = {
  wide: [
    { x: 720, y: 430, zoom: 1 },
    { x: 675, y: 505, zoom: 2.3 },
    { x: 1150, y: 560, zoom: 2.5 },
    { x: 690, y: 480, zoom: 1.75 },
  ],
  phone: [
    { x: 592, y: 440, zoom: 1.5 },
    { x: 633, y: 462, zoom: 1.75 },
    { x: 1151, y: 540, zoom: 1.7 },
    { x: 702, y: 470, zoom: 1.3 },
  ],
};

/** The picture of the trace viewer, closer and closer. */
export function startViewer(kit: Kit) {
  const frame = kit.$('.shot');
  const image = kit.$<HTMLImageElement>('.shot img');
  const views = VIEWS[kit.wide ? 'wide' : 'phone'];
  const eye = { ...views[0] };

  const look = () => {
    const scale = (image.offsetWidth / WIDTH) * eye.zoom;
    // the middle of the view, but never past the edge of the picture
    const shift = (size: number, middle: number, full: number) =>
      Math.min(0, Math.max(size - full * scale, size / 2 - middle * scale));
    const x = shift(frame.offsetWidth, eye.x, WIDTH);
    const y = shift(frame.offsetHeight, eye.y, HEIGHT);
    image.style.transform = `translate(${x}px, ${y}px) scale(${eye.zoom})`;
  };
  kit.sized(frame, look);
  image.addEventListener('load', look, { signal: kit.signal });

  let moving: JSAnimation | undefined;
  kit.choose(kit.$$('.zooms button'), (index) => {
    const view = views[index];
    if (!view) return;
    moving?.pause();
    if (kit.still) {
      Object.assign(eye, view);
      look();
    } else {
      moving = animate(eye, { ...view, duration: 460, ease: 'outCubic', onUpdate: look });
    }
  });
}

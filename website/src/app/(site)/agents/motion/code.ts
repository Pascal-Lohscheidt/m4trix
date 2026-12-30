import { animate } from 'animejs';
import type { Kit } from '@/lib/site/kit';

/** The whole agent: a part of the list lights up its lines in the code. */
export function startCodeList(kit: Kit) {
  const lines = kit.$$('#agent-route .l');
  const parts = kit.$$('.wlist li');
  const buttons = kit.$$('.wlist button');
  const show = kit.choose(buttons, (index) => {
    const { from, to } = parts[index]?.dataset ?? {};
    parts.forEach((part, i) => {
      part.classList.toggle('now', i === index);
    });
    lines.forEach((line, i) => {
      line.classList.toggle('lit', i >= Number(from) && i <= Number(to));
    });
  });
  parts.forEach((part, i) => {
    part.addEventListener(
      'pointerenter',
      (event) => {
        if (event.pointerType === 'mouse') show(i);
      },
      { signal: kit.signal },
    );
  });
}

/** Rename a field: two mistakes, and what TypeScript says about them. */
export function startTypes(kit: Kit) {
  const panes = kit.$$('.pane');
  kit.choose(kit.$$('.tyl button'), (index) => {
    panes.forEach((pane, i) => {
      pane.hidden = i !== index;
    });
    const errors = panes[index]?.querySelectorAll('.err, u');
    if (kit.still || !errors) return;
    animate(errors, { opacity: [0, 1], duration: 380, delay: 260, ease: 'outQuad' });
  });
}

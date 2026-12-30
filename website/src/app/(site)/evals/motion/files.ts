import { animate } from 'animejs';
import type { Kit } from '@/lib/site/kit';

/** The four files of a test suite, and the same function for three kinds of agents. */
export function startFiles(kit: Kit) {
  const files = kit.$$('.show .code');
  const notes = kit.$$('.show .note');
  kit.choose(kit.$$('.files button'), (index) => {
    for (const list of [files, notes]) {
      list.forEach((el, i) => {
        el.hidden = i !== index;
      });
    }
    const shown = [files[index], notes[index]].filter((el) => el !== undefined);
    if (kit.still) return;
    animate(shown, { opacity: [0, 1], y: [10, 0], duration: 420, ease: 'outExpo' });
  });

  const functions = kit.$$('.src .code');
  kit.choose(kit.$$('.tabs button'), (index) => {
    functions.forEach((el, i) => {
      el.hidden = i !== index;
    });
  });
}

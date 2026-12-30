import { animate, stagger, utils } from 'animejs';
import type { Kit } from '@/lib/site/kit';
import { average, PULL_REQUEST } from '../average';

/** The average looked fine: a slider for the limit, and which questions would pass with it. */
export function startAverage(kit: Kit) {
  const slider = kit.$<HTMLInputElement>('#eval-threshold');
  const questions = kit.$$('.one');

  const show = () => {
    const limit = Number(slider.value);
    kit.$('.limit b').textContent = String(limit);
    let passing = 0;
    questions.forEach((question, i) => {
      const passes = average(PULL_REQUEST[i]?.scores ?? []) >= limit;
      if (passes) passing++;
      const verdict = question.querySelector<HTMLElement>('.avg span');
      if (!verdict) return;
      verdict.textContent = passes ? 'would pass' : 'would fail';
      const same = question.classList.contains('thru') === passes;
      question.classList.toggle('thru', passes);
      if (!same && !kit.still) {
        animate(verdict, { opacity: [0, 1], x: [-8, 0], duration: 420, ease: 'outExpo' });
      }
    });
    kit.count(kit.$('.verdict b'), passing);
  };
  slider.addEventListener('input', show, { signal: kit.signal });
  show();

  if (kit.still) return;
  const scores = kit.$$('.one i');
  utils.set(scores, { scale: 0 });
  kit.seen(
    kit.$('.questions'),
    () => {
      animate(scores, { scale: [0, 1], duration: 620, delay: stagger(26), ease: 'outExpo' });
    },
    0.3,
  );
}

import { animate } from 'animejs';
import { highlight } from '@/lib/site/code';
import type { Kit } from '@/lib/site/kit';
import { MESSAGES, REFUSED, SHA256 } from '../training';

const STATES = [
  { title: 'Refused', text: REFUSED, cleared: false },
  {
    title: 'Ready',
    text: 'The label is stored with the trace, with the name of the person and the time.',
    cleared: true,
  },
  { title: 'Exported, 1 line', text: `sha256 ${SHA256}…`, cleared: true },
];

/** A wrong answer becomes a line of training data: corrected, cleared, exported. */
export function startTraining(kit: Kit) {
  const buttons = kit.$$('.trn button');
  const tag = kit.$('.train .tag');
  const verdict = kit.$('.train .ver');
  const file = kit.$('.train .tout .code');
  const lines = MESSAGES.map((message, i) => {
    const comma = i < MESSAGES.length - 1 ? ',' : '';
    return `<span class="l">  ${highlight(JSON.stringify(message))}${comma}</span>`;
  });
  const line = `<span class="l">{ "messages": [</span>${lines.join('')}<span class="l">] }</span>`;

  kit.choose(buttons, (index) => {
    const state = STATES[index];
    if (!state) return;
    buttons.forEach((button, i) => {
      button.classList.toggle('past', i < index);
    });
    kit.$('.train .tag b').textContent = state.cleared
      ? 'none, says a person'
      : 'nobody has looked';
    tag.classList.toggle('ok', state.cleared);
    verdict.classList.toggle('no', !state.cleared);
    verdict.classList.toggle('yes', state.cleared);
    kit.$('.train .ver b').textContent = state.title;
    kit.$('.train .ver span').textContent = state.text;
    file.innerHTML = index === STATES.length - 1 ? line : '';
    if (kit.still) return;
    animate([verdict, file], { opacity: [0, 1], y: [10, 0], duration: 420, ease: 'outExpo' });
  });
}

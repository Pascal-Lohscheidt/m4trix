import { animate, type JSAnimation } from 'animejs';
import { highlight } from '@/lib/site/code';
import type { Kit } from '@/lib/site/kit';
import { AGENTS, fileOf, sharedCode } from '@/lib/site/shop';

/** The slider from 3 to 100 agents: the map, and the one line that the newest agent needs. */
export function startNetwork(kit: Kit) {
  const slider = kit.$<HTMLInputElement>('.network input');
  const code = kit.$('.network pre');
  const lines = kit.$$<SVGPathElement>('.network path');
  const dots = kit.$$<SVGRectElement>('.network rect:not(.tri)');
  const areas = kit.$$<SVGTextElement>('.network [data-area]');

  /** `agents` with triage, which is always there. */
  const show = (agents: number) => {
    const shown = AGENTS.slice(0, agents - 1);
    const newest = shown.at(-1);
    if (!newest) return;
    slider.value = String(agents);
    slider.style.setProperty('--p', `${((agents - 3) / 97) * 100}%`);
    // not kept in a variable: the heading is made anew when it comes into view
    kit.$('.network .n').textContent = String(agents);
    for (const list of [lines, dots]) {
      list.forEach((el, i) => {
        el.classList.toggle('on', i < shown.length);
        el.classList.toggle('new', i === shown.length - 1);
      });
    }
    const topics = new Set(shown.map((agent) => agent.area));
    for (const label of areas) label.classList.toggle('on', topics.has(label.dataset.area ?? ''));

    const registration = sharedCode
      .m4(shown)
      ['network.ts']?.split('\n')
      .find((line) => line.includes(`registerAgent(${newest.id})`));
    code.innerHTML = [
      `// ${fileOf(newest)} is new, and in network.ts:`,
      ...(registration ?? '').trim().replaceAll(').', ')\n  .').split('\n'),
    ]
      .map(highlight)
      .join('\n');
  };

  let growing: JSAnimation | undefined;
  slider.addEventListener(
    'input',
    () => {
      growing?.pause();
      show(Number(slider.value));
    },
    { signal: kit.signal },
  );
  if (kit.still) {
    show(51);
    return;
  }
  show(3);
  kit.seen(
    kit.$('.network'),
    () => {
      const size = { agents: 3 };
      let last = 3;
      growing = animate(size, {
        agents: 51,
        duration: 2600,
        ease: 'inOutQuad',
        onUpdate: () => {
          const agents = Math.round(size.agents);
          if (agents === last) return;
          last = agents;
          show(agents);
        },
      });
      kit.keep(growing);
    },
    0.45,
  );
}

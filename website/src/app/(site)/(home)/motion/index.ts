import { animate, stagger } from 'animejs';
import type { Kit } from '@/lib/site/kit';
import { dropIn, pile } from '@/lib/site/tiles';
import { startChats } from './chats';
import { startKillTest } from './kill-test';
import { startNetwork } from './network';
import { startRack } from './rack';
import { startStory } from './story';

export function start(kit: Kit) {
  startRack(kit);
  startStacks(kit);
  startStory(kit);
  startKillTest(kit);
  startChats(kit);
  startNetwork(kit);
  startHosting(kit);
  startWall(kit);
  startTrace(kit);
  pile(kit, [
    ['model', 'on', 138],
    ['refund', 'on', 96],
    ['find', '', 118],
    ['answer', 'on', 150],
    ['pg', '', 104],
    ['mark', 'on', 124],
    ['model', '', 84],
    ['mcp', '', 92],
    ['refund', 'x', 112],
    ['answer', '', 78],
    ['wrench', '', 98],
    ['find', 'on', 88],
    ['mark', '', 70],
    ['model', 'on', 76],
  ]);
}

/** Four servers, four times the runs: the blocks fall onto their stacks. */
function startStacks(kit: Kit) {
  const list = kit.$('.stacks');
  kit.$$('.stacks li').forEach((column, k) => {
    dropIn(kit, list, [...column.querySelectorAll<HTMLElement>('.pl i')], {
      gap: 34,
      delay: k * 110,
    });
  });
}

/** Your app and one database: what you host falls onto a pile, and the code has two tabs. */
function startHosting(kit: Kit) {
  const list = kit.$('.piles');
  kit.$$('.piles li').forEach((column, k) => {
    const boxes = [...column.querySelectorAll<HTMLElement>('b')].reverse();
    dropIn(kit, list, boxes, { gap: 190, delay: k * 160, high: 320 });
  });
  const files = kit.$$('.window .code');
  kit.choose(kit.$$('.window .bar button'), (index) => {
    files.forEach((file, i) => {
      file.hidden = i !== index;
    });
  });
}

/** The wrong answers jump out of the wall. */
function startWall(kit: Kit) {
  const wrong = kit.$$('.wall .bad');
  if (kit.still) {
    for (const answer of wrong) answer.style.scale = '1.4';
    return;
  }
  kit.seen(
    kit.$('.wall'),
    () => {
      animate(wrong, {
        translate: ['0px 0px', '0px -26px'],
        scale: [1, 1.7],
        duration: 900,
        delay: stagger(120, { start: 300 }),
        ease: 'outElastic(1,.6)',
      });
    },
    0.4,
  );
}

function startTrace(kit: Kit) {
  if (kit.still) return;
  const box = kit.$('.trace-bars');
  const bars = kit.$$('.trace-bars i');
  for (const bar of bars) bar.style.transform = 'scaleX(0)';
  kit.seen(
    box,
    () => {
      animate(bars, { scaleX: [0, 1], duration: 700, delay: stagger(110), ease: 'outExpo' });
    },
    0.5,
  );
}

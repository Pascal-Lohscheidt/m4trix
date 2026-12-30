import type { Kit } from '@/lib/site/kit';
import { dropIn, pile } from '@/lib/site/tiles';
import { startBenchmarks } from './benchmarks';
import { startPrice } from './price';
import { startPrivacy } from './privacy';
import { startRecordedRun } from './recorded-run';
import { startTraining } from './training';
import { startViewer } from './viewer';

export function start(kit: Kit) {
  startPrivacy(kit);
  startPrice(kit);
  startPiles(kit);
  startBenchmarks(kit);
  startViewer(kit);
  startRecordedRun(kit);
  startTraining(kit);

  const examples = kit.$$('.start .src .code');
  kit.choose(kit.$$('.start .tabs button'), (index) => {
    examples.forEach((example, i) => {
      example.hidden = i !== index;
    });
  });

  pile(kit, [
    ['folder', 'on', 144],
    ['file', '', 104],
    ['model', '', 128],
    ['find', 'on', 96],
    ['clock', 'x', 118],
    ['file', 'on', 88],
    ['term', '', 112],
    ['mcp', '', 92],
    ['folder', '', 84],
    ['file', 'on', 106],
    ['model', 'on', 76],
    ['file', '', 72],
    ['mark', 'on', 98],
    ['db', '', 86],
  ]);
}

/** What you have to run: the boxes fall on their piles, the lowest one first. */
function startPiles(kit: Kit) {
  const list = kit.$('.piles');
  list.querySelectorAll('li').forEach((li, i) => {
    const boxes = [...li.querySelectorAll('b')].reverse();
    dropIn(kit, list, boxes, { gap: 150, delay: i * 200, high: 320 });
  });
}

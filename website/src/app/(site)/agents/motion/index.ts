import type { Kit } from '@/lib/site/kit';
import { pile } from '@/lib/site/tiles';
import { startCodeList, startTypes } from './code';
import { startLoad } from './load';
import { startNetwork } from './network';
import { startRecordings } from './recordings';
import { startRun } from './run';
import { startTools } from './tools';

export function start(kit: Kit) {
  startRun(kit);
  startCodeList(kit);
  startRecordings(kit);
  startTypes(kit);
  startNetwork(kit);
  startTools(kit);
  startLoad(kit);
  pile(kit, [
    ['mark', 'on', 138],
    ['refund', 'x', 104],
    ['model', '', 128],
    ['bot', 'on', 150],
    ['pg', '', 104],
    ['wrench', 'on', 118],
    ['answer', '', 86],
    ['hook', '', 96],
    ['mcp', 'on', 92],
    ['repeat', '', 84],
    ['model', 'on', 76],
    ['find', '', 98],
    ['db', 'on', 88],
    ['mark', '', 70],
  ]);
}

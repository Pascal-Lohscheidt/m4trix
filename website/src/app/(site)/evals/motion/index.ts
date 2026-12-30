import type { Kit } from '@/lib/site/kit';
import { pile } from '@/lib/site/tiles';
import { startAverage } from './average';
import { startFiles } from './files';
import { startWall } from './wall';

export function start(kit: Kit) {
  startWall(kit);
  startAverage(kit);
  startFiles(kit);
  pile(kit, [
    ['ok', 'on', 138],
    ['no', 'x', 118],
    ['ok', 'on', 96],
    ['test', '', 128],
    ['ok', 'on', 150],
    ['repeat', '', 104],
    ['model', '', 92],
    ['ok', 'on', 84],
    ['no', 'x', 74],
    ['term', '', 112],
    ['ok', 'on', 106],
    ['file', '', 88],
    ['ok', 'on', 72],
    ['mark', '', 78],
  ]);
}

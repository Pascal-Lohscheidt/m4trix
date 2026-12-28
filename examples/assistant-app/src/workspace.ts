import { resolve } from 'node:path';

/** The only directory the assistant works in: its files, its memory and its commands. */
export const WORKSPACE = resolve('agent-tmp');

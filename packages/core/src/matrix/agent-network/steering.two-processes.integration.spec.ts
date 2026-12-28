import { shareTalks } from './when-busy.spec-helper.js';

/**
 * All that `whenBusy: 'steer'` does, once more with two processes: the first run
 * goes on in one of them, and all else is asked of the other one.
 */

shareTalks();
await import('./steering.integration.spec.js');
await import('./steering.ends.integration.spec.js');

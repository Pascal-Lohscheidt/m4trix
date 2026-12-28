import { shareTalks } from './when-busy.spec-helper.js';

/**
 * All that `whenBusy` does, once more with two processes: the first run goes on in one of them, and
 * all else is asked of the other one.
 */

shareTalks();
await import('./when-busy.integration.spec.js');
await import('./when-busy.child-runs.integration.spec.js');

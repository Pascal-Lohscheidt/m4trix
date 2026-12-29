import type { WhenBusy } from '../agent-network/when-busy.js';
import { ApprovalDecided } from './events.js';

/**
 * @internal `whenBusy` for a chat, in which only a message interrupts. A decision waits: what goes on
 * may be the tool that another one has allowed, or the answer to what the user wrote instead of
 * deciding.
 */
export const decisionsWait = (whenBusy: WhenBusy | undefined): WhenBusy | undefined =>
  whenBusy === 'interrupt'
    ? (event) => (ApprovalDecided.is(event) ? 'queue' : 'interrupt')
    : whenBusy;

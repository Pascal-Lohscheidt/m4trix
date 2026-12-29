import type { RunningNetwork } from '@m4trix/core';

declare const start: () => Promise<RunningNetwork>;

// #region route
import { chatEndpoint } from '@m4trix/core';

export const { GET, POST, DELETE } = chatEndpoint(start, { whenBusy: 'interrupt' });
// #endregion route
